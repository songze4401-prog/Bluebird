using Bluebird.Desktop.Models;
using Bluebird.Desktop.ViewModels;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;

namespace Bluebird.Desktop.Views;

public sealed partial class TasksPage : Page
{
    public TasksPage()
    {
        InitializeComponent();
        ViewModel = new TasksViewModel(App.Services);
        DataContext = ViewModel;
        Loaded += OnLoaded;
    }

    public TasksViewModel ViewModel { get; }

    private async void OnLoaded(object sender, RoutedEventArgs e) => await ViewModel.InitializeAsync();

    // DataTemplate 内不能跨命名空间用 ElementName 绑定页面命令，这里用 Click + Tag 转发。

    private void OnCancelTask(object sender, RoutedEventArgs e)
    {
        if ((sender as FrameworkElement)?.Tag is TaskItem task)
        {
            ViewModel.CancelTaskCommand.Execute(task);
        }
    }

    private void OnApprove(object sender, RoutedEventArgs e)
    {
        if ((sender as FrameworkElement)?.Tag is ApprovalItem item)
        {
            ViewModel.ApproveCommand.Execute(item);
        }
    }

    private void OnReject(object sender, RoutedEventArgs e)
    {
        if ((sender as FrameworkElement)?.Tag is ApprovalItem item)
        {
            ViewModel.RejectCommand.Execute(item);
        }
    }

    private void OnExecute(object sender, RoutedEventArgs e)
    {
        if ((sender as FrameworkElement)?.Tag is ApprovalItem item)
        {
            ViewModel.ExecuteCommand.Execute(item);
        }
    }
}
