using System.Windows;
using SiteManager.Models;
using SiteManager.ViewModels;

namespace SiteManager.Views;

/// <summary>主窗口。</summary>
public partial class ShellView : Window
{
    public ShellView()
    {
        InitializeComponent();

        if (DataContext is ShellViewModel viewModel)
        {
            viewModel.ItemEditRequested += OnItemEditRequested;
        }
    }

    private void OnItemEditRequested(object? sender, ContentItem item)
    {
        if (DataContext is not ShellViewModel viewModel)
        {
            return;
        }

        var editor = new EntityEditView
        {
            DataContext = new EntityEditViewModel(
                viewModel.CurrentList?.Definition ?? EntityCatalog.Find(item.EntityType)!,
                item,
                App.Store,
                App.Api,
                App.Sync)
        };

        editor.ShowDialog();
        viewModel.CurrentList?.Reload();
    }

    private async void PullAllButton_OnClick(object sender, RoutedEventArgs e)
    {
        if (DataContext is ShellViewModel viewModel)
        {
            await viewModel.PullAllCommand.ExecuteAsync(null);
        }
    }

    private async void PushAllButton_OnClick(object sender, RoutedEventArgs e)
    {
        if (DataContext is ShellViewModel viewModel)
        {
            await viewModel.PushAllCommand.ExecuteAsync(null);
        }
    }
}
