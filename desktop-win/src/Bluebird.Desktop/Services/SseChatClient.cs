using System.Text;
using System.Text.Json;
using Bluebird.Desktop.Models;

namespace Bluebird.Desktop.Services;

/// <summary>流式事件（与 lib/stream.ts 的 StreamEvent 一一对应）。</summary>
public sealed record ChatStreamEvent(
    string Type,
    string? Content,
    string? Name,
    string? CallId,
    bool? Ok,
    string? Code,
    string? Error);

public enum ChatStreamOutcomeKind
{
    /// <summary>收到 done，载荷与非流式 /chat 同源。</summary>
    Done,

    /// <summary>服务端明确报错（带 code）。</summary>
    Error,

    /// <summary>用户主动停止。</summary>
    Aborted,

    /// <summary>一个 delta 都没收到且连不上/404：可安全回退非流式 /chat。</summary>
    Fallback,
}

public sealed class ChatStreamOutcome
{
    public ChatStreamOutcomeKind Kind { get; init; }

    public ChatResponse? Done { get; init; }

    public string? Message { get; init; }

    public string? Code { get; init; }
}

/// <summary>
/// POST /chat/stream 的 SSE 读取：按空行分帧，只取 data: 行的 JSON。
/// 分帧与事件语义照 lib/stream.ts 移植，未知 type 一律忽略（旧服务端兼容）。
/// </summary>
public sealed class SseChatClient
{
    private static readonly JsonSerializerOptions JsonOptions = new()
    {
        PropertyNameCaseInsensitive = true,
    };

    private readonly ApiClient _api;

    public SseChatClient(ApiClient api) => _api = api;

    public async Task<ChatStreamOutcome> StreamAsync(
        object payload,
        Action<ChatStreamEvent> onEvent,
        CancellationToken ct)
    {
        var json = JsonSerializer.Serialize(payload);
        using var request = _api.CreateRequest(
            HttpMethod.Post,
            "/chat/stream",
            new StringContent(json, Encoding.UTF8, "application/json"));

        HttpResponseMessage response;
        try
        {
            response = await _api.Http.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, ct);
        }
        catch (OperationCanceledException)
        {
            return new ChatStreamOutcome { Kind = ChatStreamOutcomeKind.Aborted };
        }
        catch (HttpRequestException)
        {
            return new ChatStreamOutcome { Kind = ChatStreamOutcomeKind.Fallback };
        }

        using (response)
        {
            if (!response.IsSuccessStatusCode)
            {
                var body = await response.Content.ReadAsStringAsync(ct);
                // 旧服务端没有 /chat/stream：回退非流式是安全的。
                if ((int)response.StatusCode == 404)
                {
                    return new ChatStreamOutcome { Kind = ChatStreamOutcomeKind.Fallback };
                }

                var error = ApiException.FromResponse((int)response.StatusCode, body);
                return new ChatStreamOutcome
                {
                    Kind = ChatStreamOutcomeKind.Error,
                    Message = error.Message,
                    Code = error.Code,
                };
            }

            var receivedDelta = false;
            ChatStreamOutcome? outcome = null;

            try
            {
                await using var stream = await response.Content.ReadAsStreamAsync(ct);
                using var reader = new StreamReader(stream, Encoding.UTF8);
                var frame = new StringBuilder();

                while (true)
                {
                    var line = await reader.ReadLineAsync(ct);
                    if (line is null)
                    {
                        break;
                    }

                    if (line.Length != 0)
                    {
                        frame.Append(line).Append('\n');
                        continue;
                    }

                    // 空行 = 一帧结束：处理累积的 data: 行。
                    foreach (var raw in frame.ToString().Split('\n'))
                    {
                        var trimmed = raw.TrimEnd();
                        if (!trimmed.StartsWith("data:", StringComparison.Ordinal))
                        {
                            continue;
                        }

                        var text = trimmed[5..].Trim();
                        if (text.Length == 0)
                        {
                            continue;
                        }

                        var streamEvent = TryParseEvent(text);
                        if (streamEvent is null)
                        {
                            continue;
                        }

                        if (streamEvent.Type == "delta" && !string.IsNullOrEmpty(streamEvent.Content))
                        {
                            receivedDelta = true;
                        }

                        onEvent(streamEvent);

                        if (streamEvent.Type == "done")
                        {
                            outcome = new ChatStreamOutcome
                            {
                                Kind = ChatStreamOutcomeKind.Done,
                                Done = JsonSerializer.Deserialize<ChatResponse>(text, JsonOptions),
                            };
                        }
                        else if (streamEvent.Type == "error")
                        {
                            outcome = new ChatStreamOutcome
                            {
                                Kind = ChatStreamOutcomeKind.Error,
                                Message = streamEvent.Error ?? "连接 Bluebird 失败了，再试一次。",
                                Code = streamEvent.Code,
                            };
                        }
                    }

                    frame.Clear();
                    if (outcome is not null)
                    {
                        return outcome;
                    }
                }
            }
            catch (OperationCanceledException)
            {
                return new ChatStreamOutcome { Kind = ChatStreamOutcomeKind.Aborted };
            }
            catch (IOException)
            {
                // 连接被中断：交给下面的收尾判断。
            }

            if (outcome is not null)
            {
                return outcome;
            }

            // 收到过 delta 说明生成已开始，回退会生成另一条不同回复，只能报错。
            return receivedDelta
                ? new ChatStreamOutcome
                {
                    Kind = ChatStreamOutcomeKind.Error,
                    Message = "连接 Bluebird 中断了，再试一次。",
                }
                : new ChatStreamOutcome { Kind = ChatStreamOutcomeKind.Fallback };
        }
    }

    private static ChatStreamEvent? TryParseEvent(string text)
    {
        try
        {
            using var doc = JsonDocument.Parse(text);
            var root = doc.RootElement;
            if (!root.TryGetProperty("type", out var typeElement) || typeElement.ValueKind != JsonValueKind.String)
            {
                return null;
            }

            return new ChatStreamEvent(
                typeElement.GetString() ?? string.Empty,
                GetString(root, "content"),
                GetString(root, "name"),
                GetString(root, "callId"),
                root.TryGetProperty("ok", out var ok) && ok.ValueKind is JsonValueKind.True or JsonValueKind.False
                    ? ok.GetBoolean()
                    : null,
                GetString(root, "code"),
                GetString(root, "error"));
        }
        catch (JsonException)
        {
            // 坏帧直接忽略，等下一帧。
            return null;
        }
    }

    private static string? GetString(JsonElement root, string name) =>
        root.TryGetProperty(name, out var value) && value.ValueKind == JsonValueKind.String
            ? value.GetString()
            : null;
}
