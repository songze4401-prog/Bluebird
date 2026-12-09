using System.Collections.Specialized;
using Bluebird.Desktop.ViewModels;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;

namespace Bluebird.Desktop.Views;

public sealed partial class ChatPage : Page
{
    public ChatPage()
    {
        InitializeComponent();
        ViewModel = new ChatViewModel(App.Services);
        DataContext = ViewModel;
        ViewModel.Messages.CollectionChanged += OnMessagesChanged;
        Loaded += OnLoaded;
    }

    public ChatViewModel ViewModel { get; }

    private async void OnLoaded(object sender, RoutedEventArgs e) => await ViewModel.InitializeAsync();

    /// <summary>新消息到达时滚到底部（骨架期不做“跟随/锁定”状态机）。</summary>
    private void OnMessagesChanged(object? sender, NotifyCollectionChangedEventArgs e)
    {
        if (e.Action != NotifyCollectionChangedAction.Add || ViewModel.Messages.Count == 0)
        {
            return;
        }

        MessagesView.ScrollIntoView(ViewModel.Messages[^1]);
    }
}
