using System.Net;
using System.Net.Http;
using System.Net.Http.Json;
using System.Text;
using System.Text.Json;
using System.Text.Json.Serialization;

namespace SiteManager.Services;

/// <summary>服务器返回的业务错误。</summary>
public sealed class ApiException : Exception
{
    /// <summary>HTTP 状态码。</summary>
    public int Status { get; }

    public ApiException(int status, string message) : base(message)
    {
        Status = status;
    }
}

/// <summary>
/// 与网站后台 API 的通信。
///
/// 会话用 Cookie（connect.sid）维持 —— 与浏览器里的后台完全一致，
/// 所以桌面端登录一次就能调用所有 requireAuth 的接口。
/// </summary>
public sealed class SiteApiClient : IDisposable
{
    private static readonly JsonSerializerOptions JsonOptions = new()
    {
        PropertyNamingPolicy = JsonNamingPolicy.CamelCase,
        DefaultIgnoreCondition = JsonIgnoreCondition.WhenWritingNull,
        Encoder = System.Text.Encodings.Web.JavaScriptEncoder.UnsafeRelaxedJsonEscaping
    };

    private readonly HttpClient _http;
    private readonly CookieContainer _cookies = new();

    /// <summary>当前站点地址（规范化到不带结尾斜杠）。</summary>
    public string BaseUrl { get; private set; } = string.Empty;

    /// <summary>是否已登录。</summary>
    public bool IsAuthenticated { get; private set; }

    /// <summary>登录后的账号（邮箱或用户名）。</summary>
    public string? Account { get; private set; }

    public SiteApiClient()
    {
        var handler = new HttpClientHandler
        {
            CookieContainer = _cookies,
            UseCookies = true,
            AllowAutoRedirect = true
        };
        _http = new HttpClient(handler)
        {
            Timeout = TimeSpan.FromSeconds(30)
        };
    }

    /// <summary>切换站点地址（会清掉旧的会话）。</summary>
    public void SetBaseUrl(string baseUrl)
    {
        var normalized = (baseUrl ?? string.Empty).Trim().TrimEnd('/');
        if (normalized.Length == 0)
        {
            throw new ArgumentException("站点地址不能为空", nameof(baseUrl));
        }

        if (!normalized.StartsWith("http://", StringComparison.OrdinalIgnoreCase) &&
            !normalized.StartsWith("https://", StringComparison.OrdinalIgnoreCase))
        {
            normalized = "https://" + normalized;
        }

        BaseUrl = normalized;
        IsAuthenticated = false;
        Account = null;
    }

    /// <summary>登录。成功后 Cookie 留在容器里，后续请求自动带上。</summary>
    public async Task LoginAsync(string account, string password, CancellationToken cancellationToken = default)
    {
        if (string.IsNullOrWhiteSpace(BaseUrl))
        {
            throw new ApiException(0, "请先填写站点地址");
        }

        try
        {
            using var response = await _http.PostAsJsonAsync(
                $"{BaseUrl}/api/login",
                new { username = account, password },
                JsonOptions,
                cancellationToken);

            var body = await ReadBody(response, cancellationToken);
            if (!response.IsSuccessStatusCode)
            {
                var message = TryGetError(body) ?? $"登录失败（HTTP {(int)response.StatusCode}）";
                throw new ApiException((int)response.StatusCode, message);
            }

            IsAuthenticated = true;
            Account = account;
        }
        catch (HttpRequestException ex)
        {
            throw new ApiException(0, $"连不上站点：{ex.Message}");
        }
    }

    /// <summary>退出登录（清掉本地 Cookie）。</summary>
    public void Logout()
    {
        IsAuthenticated = false;
        Account = null;

        // .NET 的 CookieContainer 没有 ExpireAllCookies，只能逐个标记过期
        foreach (Cookie cookie in _cookies.GetAllCookies())
        {
            cookie.Expired = true;
        }
    }

    /// <summary>GET 一个 JSON 接口。</summary>
    public async Task<JsonElement> GetAsync(string path, CancellationToken cancellationToken = default)
    {
        using var response = await SendAsync(HttpMethod.Get, path, null, cancellationToken);
        return await ReadBody(response, cancellationToken);
    }

    /// <summary>POST 一个 JSON 接口。</summary>
    public async Task<JsonElement> PostAsync(string path, object payload, CancellationToken cancellationToken = default)
    {
        using var response = await SendAsync(HttpMethod.Post, path, payload, cancellationToken);
        return await ReadBody(response, cancellationToken);
    }

    /// <summary>PUT 一个 JSON 接口。</summary>
    public async Task<JsonElement> PutAsync(string path, object payload, CancellationToken cancellationToken = default)
    {
        using var response = await SendAsync(HttpMethod.Put, path, payload, cancellationToken);
        return await ReadBody(response, cancellationToken);
    }

    /// <summary>DELETE 一个接口。</summary>
    public async Task DeleteAsync(string path, CancellationToken cancellationToken = default)
    {
        using var response = await SendAsync(HttpMethod.Delete, path, null, cancellationToken);
        await ReadBody(response, cancellationToken);
    }

    private async Task<HttpResponseMessage> SendAsync(
        HttpMethod method,
        string path,
        object? payload,
        CancellationToken cancellationToken)
    {
        var url = BuildUrl(path);
        using var request = new HttpRequestMessage(method, url);
        request.Headers.Accept.Add(new System.Net.Http.Headers.MediaTypeWithQualityHeaderValue("application/json"));

        if (payload is not null)
        {
            var json = JsonSerializer.Serialize(payload, JsonOptions);
            request.Content = new StringContent(json, Encoding.UTF8, "application/json");
        }

        HttpResponseMessage response;
        try
        {
            response = await _http.SendAsync(request, cancellationToken);
        }
        catch (HttpRequestException ex)
        {
            throw new ApiException(0, $"请求失败：{ex.Message}");
        }
        catch (TaskCanceledException) when (!cancellationToken.IsCancellationRequested)
        {
            throw new ApiException(0, "请求超时，站点可能不可达");
        }

        if (response.StatusCode is HttpStatusCode.Unauthorized or HttpStatusCode.Forbidden)
        {
            var detail = await SafeReadAsync(response, cancellationToken);
            throw new ApiException((int)response.StatusCode,
                TryGetErrorFromText(detail) ?? "登录已过期，请重新登录");
        }

        return response;
    }

    private string BuildUrl(string path)
    {
        if (path.StartsWith("http://", StringComparison.OrdinalIgnoreCase) ||
            path.StartsWith("https://", StringComparison.OrdinalIgnoreCase))
        {
            return path;
        }

        return BaseUrl + (path.StartsWith('/') ? path : "/" + path);
    }

    private static async Task<JsonElement> ReadBody(HttpResponseMessage response, CancellationToken cancellationToken)
    {
        var text = await response.Content.ReadAsStringAsync(cancellationToken);
        if (!response.IsSuccessStatusCode)
        {
            var message = TryGetErrorFromText(text) ?? $"请求失败（HTTP {(int)response.StatusCode}）";
            throw new ApiException((int)response.StatusCode, message);
        }

        if (string.IsNullOrWhiteSpace(text))
        {
            return default;
        }

        try
        {
            using var document = JsonDocument.Parse(text);
            return document.RootElement.Clone();
        }
        catch (JsonException)
        {
            return default;
        }
    }

    private static async Task<string> SafeReadAsync(HttpResponseMessage response, CancellationToken cancellationToken)
    {
        try
        {
            return await response.Content.ReadAsStringAsync(cancellationToken);
        }
        catch
        {
            return string.Empty;
        }
    }

    private static string? TryGetError(JsonElement body)
    {
        return body.ValueKind == JsonValueKind.Object && body.TryGetProperty("error", out var error)
            ? error.GetString()
            : null;
    }

    private static string? TryGetErrorFromText(string text)
    {
        if (string.IsNullOrWhiteSpace(text))
        {
            return null;
        }

        try
        {
            using var document = JsonDocument.Parse(text);
            return TryGetError(document.RootElement);
        }
        catch (JsonException)
        {
            return null;
        }
    }

    public void Dispose()
    {
        _http.Dispose();
    }
}
