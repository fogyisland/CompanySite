using System.Windows;
using System.Windows.Controls;
using SiteManager.ViewModels;

namespace SiteManager.Views;

/// <summary>登录窗口。</summary>
public partial class LoginView : Window
{
    public LoginView()
    {
        InitializeComponent();

        if (DataContext is LoginViewModel viewModel)
        {
            viewModel.LoggedIn += OnLoggedIn;
        }
    }

    private void OnLoggedIn(object? sender, EventArgs e)
    {
        DialogResult = true;
        Close();
    }

    private void PasswordBox_OnPasswordChanged(object sender, RoutedEventArgs e)
    {
        if (DataContext is LoginViewModel viewModel)
        {
            viewModel.Password = PasswordBox.Password;
        }
    }

    private async void LoginButton_OnClick(object sender, RoutedEventArgs e)
    {
        if (DataContext is LoginViewModel viewModel)
        {
            await viewModel.LoginCommand.ExecuteAsync(null);
        }
    }
}
