using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Text.Json;

namespace Bluebird.Desktop.Services;

/// <summary>
/// 服务端错误体统一形状：{ error, code }（与 lib/api/types.ts 的 ApiErrorPayload 对齐）。
/// </summary>
public sealed class ApiException : Exception
{
    public ApiException(string message, int status, string? code)
        : base(message)
    {
        Status = status;
        Code = code;
    }

    public int Status { get; }

    public string? Code { get; }

    public static ApiException FromResponse(int status, string body)
    {
        string? message = null;
        string? code = null;

        try
        {
            using var doc = JsonDocument.Parse(body);
            if (doc.RootElement.TryGetProperty("error", out var error) && error.ValueKind == JsonValueKind.String)
            {
                message = error.GetString();
            }

            if (doc.RootElement.TryGetProperty("code", out var codeElement) && codeElement.ValueKind == JsonValueKind.String)
            {
                code = codeElement.GetString();
            }
        }
        catch (JsonException)
        {
            // 非 JSON 错误体：用默认文案。
        }

        return new ApiException(message ?? $"请求失败（HTTP {status}）", status, code);
    }
}

/// <summary>
/// 后端 HTTP 客户端。BaseUrl / Token 每次请求现读设置，改完立即生效。
/// 超时按聊天链路放宽（服务端 Agent 工具轮可能跑上百秒），不要用默认 100s。
/// </summary>
public sealed class ApiClient
{
    private static readonly JsonSerializerOptions JsonOptions = new()
    {
        PropertyNameCaseInsensitive = true,
    };

    private readonly SettingsStore _settings;
    private readonly HttpClient _http;

    public ApiClient(SettingsStore settings)
    {
        _settings = settings;
        _http = new HttpClient { Timeout = TimeSpan.FromSeconds(200) };
    }

    internal HttpClient Http => _http;

    public string BaseUrl => _settings.BaseUrl.TrimEnd('/');

    public HttpRequestMessage CreateRequest(HttpMethod method, string path, HttpContent? content = null)
    {
        var request = new HttpRequestMessage(method, $"{BaseUrl}{path}") { Content = content };
        if (!string.IsNullOrWhiteSpace(_settings.Token))
        {
            request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", _settings.Token);
        }

        return request;
    }

    public async Task<T> SendJsonAsync<T>(HttpMethod method, string path, object? body = null, CancellationToken ct = default)
    {
        HttpContent? content = null;
        if (body is not null)
        {
            // 显式序列化再包 StringContent：避免 JsonContent.Create 的泛型/非泛型重载歧义。
            content = new StringContent(
                JsonSerializer.Serialize(body, JsonOptions),
                System.Text.Encoding.UTF8,
                "application/json");
        }

        using var request = CreateRequest(method, path, content);
        using var response = await _http.SendAsync(request, ct);
        var text = await response.Content.ReadAsStringAsync(ct);

        if (!response.IsSuccessStatusCode)
        {
            throw ApiException.FromResponse((int)response.StatusCode, text);
        }

        if (string.IsNullOrWhiteSpace(text))
        {
            return default!;
        }

        return JsonSerializer.Deserialize<T>(text, JsonOptions)!;
    }

    public Task<T> GetAsync<T>(string path, CancellationToken ct = default) =>
        SendJsonAsync<T>(HttpMethod.Get, path, null, ct);

    public Task<T> PostAsync<T>(string path, object? body = null, CancellationToken ct = default) =>
        SendJsonAsync<T>(HttpMethod.Post, path, body, ct);

    public Task<T> PutAsync<T>(string path, object? body = null, CancellationToken ct = default) =>
        SendJsonAsync<T>(HttpMethod.Put, path, body, ct);

    public Task DeleteAsync(string path, object? body = null, CancellationToken ct = default) =>
        SendJsonAsync<object>(HttpMethod.Delete, path, body, ct);

    /// <summary>取原始响应文本（骨架期用于展示尚未定型的字段，如默认模型）。</summary>
    public async Task<string> GetRawAsync(string path, CancellationToken ct = default)
    {
        using var request = CreateRequest(HttpMethod.Get, path);
        using var response = await _http.SendAsync(request, ct);
        var text = await response.Content.ReadAsStringAsync(ct);

        if (!response.IsSuccessStatusCode)
        {
            throw ApiException.FromResponse((int)response.StatusCode, text);
        }

        return text;
    }
}
