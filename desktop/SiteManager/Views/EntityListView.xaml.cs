using System.Windows;
using System.Windows.Controls;
using System.Windows.Input;
using SiteManager.Models;
using SiteManager.ViewModels;

namespace SiteManager.Views;

/// <summary>某一类内容的列表。</summary>
public partial class EntityListView : UserControl
{
    public EntityListView()
    {
        InitializeComponent();
    }

    /// <summary>双击一行 = 打开编辑器。</summary>
    private void ItemList_OnMouseDoubleClick(object sender, MouseButtonEventArgs e)
    {
        if (sender is ListView list && list.SelectedItem is ContentItem item
            && DataContext is EntityListViewModel viewModel)
        {
            viewModel.EditCommand.Execute(item);
        }
    }

    private void CreateButton_OnClick(object sender, RoutedEventArgs e)
    {
        if (DataContext is EntityListViewModel viewModel)
        {
            viewModel.CreateNewCommand.Execute(null);
        }
    }

    private async void PullButton_OnClick(object sender, RoutedEventArgs e)
    {
        if (DataContext is EntityListViewModel viewModel)
        {
            await viewModel.PullCommand.ExecuteAsync(null);
        }
    }

    private async void PushButton_OnClick(object sender, RoutedEventArgs e)
    {
        if (DataContext is EntityListViewModel viewModel)
        {
            await viewModel.PushCommand.ExecuteAsync(null);
        }
    }

    private void ClearSearch_OnClick(object sender, RoutedEventArgs e)
    {
        if (DataContext is EntityListViewModel viewModel)
        {
            viewModel.SearchText = string.Empty;
        }
    }

    private void FilterChip_OnClick(object sender, RoutedEventArgs e)
    {
        if (sender is FrameworkElement { Tag: string tag }
            && DataContext is EntityListViewModel viewModel
            && Enum.TryParse<ItemFilter>(tag, out var filter))
        {
            viewModel.SetFilter(filter);
        }
    }

    private void DeleteButton_OnClick(object sender, RoutedEventArgs e)
    {
        if (sender is not FrameworkElement { DataContext: ContentItem item }
            || DataContext is not EntityListViewModel viewModel)
        {
            return;
        }

        var hint = string.IsNullOrEmpty(item.RemoteId)
            ? "仅删除本地草稿，不影响网站。"
            : "推送后将从网站删除这条内容。";
        var answer = MessageBox.Show(
            Window.GetWindow(this),
            $"确定删除「{item.Title}」吗？\n{hint}",
            "删除确认",
            MessageBoxButton.YesNo,
            MessageBoxImage.Warning);

        if (answer == MessageBoxResult.Yes)
        {
            viewModel.DeleteCommand.Execute(item);
        }
    }
}