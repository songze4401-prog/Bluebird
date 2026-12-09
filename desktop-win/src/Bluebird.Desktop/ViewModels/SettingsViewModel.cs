using System.Text.Json;
using Bluebird.Desktop.Services;
using CommunityToolkit.Mvvm.ComponentModel;
using CommunityToolkit.Mvvm.Input;

namespace Bluebird.Desktop.ViewModels;

public sealed partial class SettingsViewModel : ObservableObject
{
    private readonly AppServices _services;

    [ObservableProperty]
    private string _baseUrl;

    [ObservableProperty]
    private string _token;

    [ObservableProperty]
    private string _statusText = string.Empty;

    [ObservableProperty]
    private string _defaultModelInfo = string.Empty;

    public SettingsViewModel(AppServices services)
    {
        _services = services;
        _baseUrl = services.Settings.BaseUrl;
        _token = services.Settings.Token;
    }

    public Task InitializeAsync() => LoadDefaultModelAsync();

    /// <summary>存回本地设置；ApiClient 每次请求现读，改完立即生效。</summary>
    [RelayCommand]
    private void Save()
    {
        _services.Settings.BaseUrl = BaseUrl.Trim();
        _services.Settings.Token = Token.Trim();
        StatusText = "已保存";
    }

    /// <summary>连接测试：拿 /sessions 探活（走鉴权，Token 错会 401）。</summary>
    [RelayCommand]
    private async Task TestConnectionAsync()
    {
        try
        {
            var payload = await _services.Api.GetAsync<Models.SessionsResponse>("/sessions");
            var count = payload.Sessions?.Count ?? 0;
            StatusText = $"连接正常（{count} 个会话）";
        }
        catch (Exception ex)
        {
            StatusText = $"连接失败：{ex.Message}";
        }
    }

    /// <summary>默认模型信息：骨架期只原样展示服务端返回，不做字段猜测。</summary>
    [RelayCommand]
    private async Task LoadDefaultModelAsync()
    {
        try
        {
            var raw = await _services.Api.GetRawAsync("/model-providers/default");
            DefaultModelInfo = PrettyJson(raw);
            StatusText = string.Empty;
        }
        catch (Exception ex)
        {
            DefaultModelInfo = string.Empty;
            StatusText = $"默认模型读取失败：{ex.Message}";
        }
    }

    private static string PrettyJson(string raw)
    {
        try
        {
            using var doc = JsonDocument.Parse(raw);
            return JsonSerializer.Serialize(doc.RootElement, new JsonSerializerOptions { WriteIndented = true });
        }
        catch (JsonException)
        {
            return raw;
        }
    }
}
