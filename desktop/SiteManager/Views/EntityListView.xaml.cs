using System.Windows;
using System.Windows.Controls;
using SiteManager.ViewModels;

namespace SiteManager.Views;

/// <summary>某一类内容的列表。</summary>
public partial class EntityListView : UserControl
{
    public EntityListView()
    {
        InitializeComponent();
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
