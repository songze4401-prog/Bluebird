namespace Bluebird.Desktop.Services;

/// <summary>全局服务装配（骨架期手工 new，不引 DI 容器）。</summary>
public sealed class AppServices
{
    public AppServices()
    {
        Settings = new SettingsStore();
        Api = new ApiClient(Settings);
        ChatStream = new SseChatClient(Api);
    }

    public SettingsStore Settings { get; }

    public ApiClient Api { get; }

    public SseChatClient ChatStream { get; }
}
