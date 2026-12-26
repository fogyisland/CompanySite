using System.Windows;
using SiteManager.Models;
using SiteManager.Services;
using SiteManager.ViewModels;

namespace SiteManager.Views;

/// <summary>主窗口。</summary>
public partial class ShellView : Window
{
    private ShellViewModel? _boundViewModel;

    public ShellView()
    {
        InitializeComponent();
        WindowThemeHelper.Attach(this);

        // 与登录窗口同理：DataContext 是构造后赋值的，构造时挂事件永远挂不上。
        DataContextChanged += OnDataContextChanged;
    }

    private void OnDataContextChanged(object sender, DependencyPropertyChangedEventArgs e)
    {
        if (_boundViewModel is not null)
        {
            _boundViewModel.ItemEditRequested -= OnItemEditRequested;
        }

        _boundViewModel = DataContext as ShellViewModel;
        if (_boundViewModel is not null)
        {
            _boundViewModel.ItemEditRequested += OnItemEditRequested;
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
        viewModel.ReloadAllLists();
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
