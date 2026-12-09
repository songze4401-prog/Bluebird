using System.Linq;
using Bluebird.Desktop.Services;
using Bluebird.Desktop.Views;
using Microsoft.UI.Windowing;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Windows.Graphics;

namespace Bluebird.Desktop;

public sealed partial class MainWindow : Window
{
    private readonly SettingsStore _settings = App.Services.Settings;

    public MainWindow()
    {
        InitializeComponent();
        RestoreWindowSize();
        Closed += (_, _) => SaveWindowSize();

        Nav.SelectedItem = Nav.MenuItems.OfType<NavigationViewItem>().FirstOrDefault();
    }
    private void Nav_SelectionChanged(NavigationView sender, NavigationViewSelectionChangedEventArgs args)
    {
        var tag = (args.SelectedItem as NavigationViewItem)?.Tag as string;
        var pageType = tag switch
        {
            "chat" => typeof(ChatPage),
            "tasks" => typeof(TasksPage),
            "files" => typeof(FilesPage),
            "settings" => typeof(SettingsPage),
            _ => typeof(ChatPage),
        };

        if (ContentFrame.CurrentSourcePageType != pageType)
        {
            ContentFrame.Navigate(pageType);
        }
    }

    /// <summary>恢复上次窗口尺寸；首次启动给一个适合桌面宽屏的默认值。</summary>
    private void RestoreWindowSize()
    {
        var width = _settings.WindowWidth;
        var height = _settings.WindowHeight;
        if (width is > 400 and < 8000 && height is > 300 and < 8000)
        {
            AppWindow.Resize(new SizeInt32((int)width.Value, (int)height.Value));
        }
        else
        {
            AppWindow.Resize(new SizeInt32(1280, 820));
        }
    }

    private void SaveWindowSize()
    {
        var size = AppWindow.Size;
        _settings.WindowWidth = size.Width;
        _settings.WindowHeight = size.Height;
    }
}
