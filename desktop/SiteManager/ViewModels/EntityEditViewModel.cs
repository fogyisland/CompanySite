using System.Collections.ObjectModel;
using CommunityToolkit.Mvvm.ComponentModel;
using CommunityToolkit.Mvvm.Input;
using SiteManager.Data;
using SiteManager.Models;
using SiteManager.Services;

namespace SiteManager.ViewModels;

/// <summary>对象数组里可编辑的一项（价格方案、课程链接）。</summary>
public sealed partial class EditableEntry : ObservableObject
{
    [ObservableProperty]
    private string _key = string.Empty;

    [ObservableProperty]
    private string _value = string.Empty;

    /// <summary>子字段（结构化对象用）。</summary>
    public List<KeyValueEntry> SubValues { get; } = new();
}

/// <summary>编辑器里的一行（对应一个字段）。</summary>
public sealed partial class FieldRowViewModel : ObservableObject
{
    private readonly ContentItem _item;

    public FieldRowViewModel(FieldDef field, ContentItem item)
    {
        Field = field;
        _item = item;

        if (field.Kind == FieldKind.CheckBox)
        {
            BoolValue = item.Values.TryGetValue(field.Key, out var flag)
                        && (flag == "1" || string.Equals(flag, "true", StringComparison.OrdinalIgnoreCase));
        }
        else if (field.Kind == FieldKind.MultiSelect)
        {
            // 多选（标签）用逗号分隔的 slug 表示：比做一套多选列表更好用，
            // 也避免编辑器必须先知道服务器上有哪些标签。
            TextValue = item.MultiValues.TryGetValue(field.Key, out var tags)
                ? string.Join(", ", tags)
                : string.Empty;
        }
        else if (field.Kind is FieldKind.ObjectList or FieldKind.KeyValueList)
        {
            TextValue = FormatEntries(item, field);
        }
        else
        {
            TextValue = item.Values.TryGetValue(field.Key, out var text) ? text ?? string.Empty : string.Empty;
        }
    }

    /// <summary>字段定义。</summary>
    public FieldDef Field { get; }

    /// <summary>字段类型（供模板选择器使用）。</summary>
    public FieldKind Kind => Field.Kind;

    /// <summary>单行 / 多行 / HTML 文本。</summary>
    [ObservableProperty]
    private string _textValue = string.Empty;

    /// <summary>开关值。</summary>
    [ObservableProperty]
    private bool _boolValue;

    /// <summary>把界面上的值写回条目。</summary>
    public void Apply()
    {
        switch (Field.Kind)
        {
            case FieldKind.CheckBox:
                Write(BoolValue ? "1" : "0", BoolValue);
                break;

            case FieldKind.MultiSelect:
                var tags = (TextValue ?? string.Empty)
                    .Split(new[] { ',', '，', ' ', '\n' }, StringSplitOptions.RemoveEmptyEntries)
                    .Select(v => v.Trim())
                    .Where(v => v.Length > 0)
                    .Distinct(StringComparer.Ordinal)
                    .ToList();
                if (_item.KnownFields.Contains(Field.Key) || tags.Count > 0)
                {
                    _item.MultiValues[Field.Key] = tags;
                    MarkKnown();
                }

                break;

            case FieldKind.ObjectList:
            case FieldKind.KeyValueList:
                var entries = ParseEntries(TextValue);
                if (_item.KnownFields.Contains(Field.Key) || entries.Count > 0)
                {
                    _item.ListValues[Field.Key] = entries;
                    MarkKnown();
                }

                break;

            default:
                Write(TextValue ?? string.Empty, !string.IsNullOrEmpty(TextValue));
                break;
        }
    }

    /// <summary>
    /// 写回一个标量字段。
    ///
    /// 服务器给过的字段照写；没给过的字段（典型是 courseLinks）只有在
    /// 用户真的填了内容时才写 —— 否则空值会被当成「清空」推回服务器。
    /// </summary>
    private void Write(string value, bool hasContent)
    {
        if (_item.KnownFields.Contains(Field.Key) || hasContent || string.IsNullOrEmpty(_item.RemoteId))
        {
            _item.Values[Field.Key] = value;
            MarkKnown();
        }
    }

    private void MarkKnown()
    {
        if (!_item.KnownFields.Contains(Field.Key))
        {
            _item.KnownFields.Add(Field.Key);
        }
    }

    /// <summary>结构化列表 → 文本（每行一条，列之间用 | 分隔）。</summary>
    private static string FormatEntries(ContentItem item, FieldDef field)
    {
        if (!item.ListValues.TryGetValue(field.Key, out var entries) || entries.Count == 0)
        {
            return string.Empty;
        }

        return string.Join("\n", entries.Select(e =>
            e.Parts.Count > 0 ? string.Join("|", e.Parts) : $"{e.Key}|{e.Value}"));
    }

    /// <summary>文本 → 结构化列表。</summary>
    private static List<KeyValueEntry> ParseEntries(string? text)
    {
        var result = new List<KeyValueEntry>();
        if (string.IsNullOrWhiteSpace(text))
        {
            return result;
        }

        foreach (var line in text.Split('\n', StringSplitOptions.RemoveEmptyEntries))
        {
            var trimmed = line.Trim();
            if (trimmed.Length == 0)
            {
                continue;
            }

            var parts = trimmed.Split('|').Select(p => p.Trim()).ToList();
            result.Add(new KeyValueEntry
            {
                Key = parts.Count > 0 ? parts[0] : string.Empty,
                Value = parts.Count > 1 ? parts[1] : string.Empty,
                Parts = parts
            });
        }

        return result;
    }
}

/// <summary>条目编辑器。</summary>
public sealed partial class EntityEditViewModel : ObservableObject
{
    private readonly LocalStore _store;
    private readonly SiteApiClient _api;
    private readonly SyncService _sync;

    [ObservableProperty]
    private string _statusMessage = string.Empty;

    [ObservableProperty]
    private bool _isBusy;

    public EntityEditViewModel(EntityDef definition, ContentItem item, LocalStore store, SiteApiClient api, SyncService sync)
    {
        Definition = definition;
        Item = item;
        _store = store;
        _api = api;
        _sync = sync;

        Rows = new ObservableCollection<FieldRowViewModel>(
            definition.Fields.Select(field => new FieldRowViewModel(field, item)));
    }

    /// <summary>实体定义。</summary>
    public EntityDef Definition { get; }

    /// <summary>正在编辑的条目。</summary>
    public ContentItem Item { get; }

    /// <summary>字段行。</summary>
    public ObservableCollection<FieldRowViewModel> Rows { get; }

    /// <summary>是否已推送过（有远端 id）。</summary>
    public bool HasRemote => !string.IsNullOrEmpty(Item.RemoteId);

    /// <summary>保存到本地。</summary>
    [RelayCommand]
    private void Save()
    {
        foreach (var row in Rows)
        {
            row.Apply();
        }

        Item.LocalUpdatedAt = DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss");
        if (Item.Sync == SyncStatus.Synced)
        {
            Item.Sync = SyncStatus.Modified;
        }

        RefreshDisplayFields();
        _store.Save(Item);
        StatusMessage = "已保存到本地（点「推送」上传到网站）";
    }

    /// <summary>
    /// 把界面上改过的字段同步到列表用的显示字段（标题 / 副标题 / 状态）。
    ///
    /// 这些字段是拉取时从服务器快照下来的，编辑后不刷新的话：
    /// 列表标题还是旧的，本地新建的条目则根本没有标题（一片空白）。
    /// </summary>
    private void RefreshDisplayFields()
    {
        if (Definition.TitleField is not null
            && Item.Values.TryGetValue(Definition.TitleField, out var title)
            && !string.IsNullOrWhiteSpace(title))
        {
            Item.Title = title!;
        }

        if (Definition.SubtitleField is not null
            && Item.Values.TryGetValue(Definition.SubtitleField, out var subtitle)
            && !string.IsNullOrWhiteSpace(subtitle))
        {
            Item.Slug = subtitle!;
        }

        if (Definition.StatusField is not null
            && Item.Values.TryGetValue(Definition.StatusField, out var status))
        {
            Item.Status = status ?? string.Empty;
        }
    }

    /// <summary>保存并立即推送。</summary>
    [RelayCommand]
    private async Task SaveAndPushAsync()
    {
        Save();
        IsBusy = true;
        try
        {
            var summary = await _sync.PushAsync(Definition, new Progress<string>(m => StatusMessage = m));
            StatusMessage = summary.Errors.Count > 0 ? summary.Errors[0] : "已推送到网站";
        }
        catch (Exception ex)
        {
            StatusMessage = $"推送失败：{ex.Message}";
        }
        finally
        {
            IsBusy = false;
        }
    }

    /// <summary>发布。</summary>
    [RelayCommand]
    private async Task PublishAsync()
    {
        if (string.IsNullOrEmpty(Item.RemoteId) || !Definition.SupportsPublish)
        {
            return;
        }

        IsBusy = true;
        try
        {
            await _api.PostAsync(
                Definition.PublishEndpoint!.Replace("{id}", Uri.EscapeDataString(Item.RemoteId)),
                new { });
            StatusMessage = "已发布";
        }
        catch (ApiException ex)
        {
            StatusMessage = $"发布失败：{ex.Message}";
        }
        finally
        {
            IsBusy = false;
        }
    }

    /// <summary>撤稿。</summary>
    [RelayCommand]
    private async Task UnpublishAsync()
    {
        if (string.IsNullOrEmpty(Item.RemoteId) || string.IsNullOrEmpty(Definition.UnpublishEndpoint))
        {
            return;
        }

        IsBusy = true;
        try
        {
            await _api.PostAsync(
                Definition.UnpublishEndpoint.Replace("{id}", Uri.EscapeDataString(Item.RemoteId)),
                new { });
            StatusMessage = "已撤稿";
        }
        catch (ApiException ex)
        {
            StatusMessage = $"撤稿失败：{ex.Message}";
        }
        finally
        {
            IsBusy = false;
        }
    }
}
