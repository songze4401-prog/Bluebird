using Bluebird.Desktop.ViewModels;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;

namespace Bluebird.Desktop.Views;

public sealed partial class FilesPage : Page
{
    public FilesPage()
    {
        InitializeComponent();
        ViewModel = new FilesViewModel(App.Services);
        DataContext = ViewModel;
        Loaded += OnLoaded;
    }

    public FilesViewModel ViewModel { get; }

    private async void OnLoaded(object sender, RoutedEventArgs e) => await ViewModel.InitializeAsync();
}
