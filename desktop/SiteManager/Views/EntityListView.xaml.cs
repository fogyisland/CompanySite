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
}
