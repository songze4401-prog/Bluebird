using Bluebird.Desktop.Services;
using Microsoft.UI.Xaml;

namespace Bluebird.Desktop;

public partial class App : Application
{
    private Window? _window;

    /// <summary>全局服务（设置、HTTP、SSE）。骨架期手工装配，不引 DI 容器。</summary>
    public static AppServices Services { get; } = new();

    public App()
    {
        InitializeComponent();
        UnhandledException += OnUnhandledException;
    }

    protected override void OnLaunched(LaunchActivatedEventArgs args)
    {
        _window = new MainWindow();
        _window.Activate();
    }

    private void OnUnhandledException(object sender, Microsoft.UI.Xaml.UnhandledExceptionEventArgs e)
    {
        // 骨架期：把未处理异常落到安装目录 crash.log，便于排查；同时标记已处理避免直接闪退。
        try
        {
            var path = System.IO.Path.Combine(AppContext.BaseDirectory, "crash.log");
            System.IO.File.AppendAllText(
                path,
                $"[{DateTime.Now:yyyy-MM-dd HH:mm:ss}] {e.Exception}\n\n");
        }
        catch
        {
            // 日志写不进去也不能再抛。
        }

        e.Handled = true;
    }
}
