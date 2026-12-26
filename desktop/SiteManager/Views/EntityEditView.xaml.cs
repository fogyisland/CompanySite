using System.Windows;
using SiteManager.Services;
using SiteManager.ViewModels;

namespace SiteManager.Views;

/// <summary>条目编辑器窗口。</summary>
public partial class EntityEditView : Window
{
    public EntityEditView()
    {
        InitializeComponent();
        WindowThemeHelper.Attach(this);
    }

    private void RichEditor_OnSaveRequested(object? sender, EventArgs e)
    {
        if (DataContext is EntityEditViewModel viewModel)
        {
            viewModel.SaveCommand.Execute(null);
        }
    }

    private async void RichEditor_OnSaveAndPushRequested(object? sender, EventArgs e)
    {
        if (DataContext is EntityEditViewModel viewModel)
        {
            await viewModel.SaveAndPushCommand.ExecuteAsync(null);
        }
    }

    private void SaveButton_OnClick(object sender, RoutedEventArgs e)
    {
        if (DataContext is EntityEditViewModel viewModel)
        {
            viewModel.SaveCommand.Execute(null);
        }
    }

    private async void SaveAndPushButton_OnClick(object sender, RoutedEventArgs e)
    {
        if (DataContext is EntityEditViewModel viewModel)
        {
            await viewModel.SaveAndPushCommand.ExecuteAsync(null);
        }
    }

    private async void PublishButton_OnClick(object sender, RoutedEventArgs e)
    {
        if (DataContext is EntityEditViewModel viewModel)
        {
            await viewModel.PublishCommand.ExecuteAsync(null);
        }
    }

    private async void UnpublishButton_OnClick(object sender, RoutedEventArgs e)
    {
        if (DataContext is EntityEditViewModel viewModel)
        {
            await viewModel.UnpublishCommand.ExecuteAsync(null);
        }
    }

    private void CloseButton_OnClick(object sender, RoutedEventArgs e)
    {
        Close();
    }
}
