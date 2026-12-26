using System.Globalization;
using System.Text.Json;
using SiteManager.Data;
using SiteManager.Models;

namespace SiteManager.Services;

/// <summary>一次拉取的结果。</summary>
public sealed class SyncSummary
{
    /// <summary>服务器上的条数。</summary>
    public int Fetched { get; set; }

    /// <summary>新增到本地的条数。</summary>
    public int Added { get; set; }

    /// <summary>被服务器版本覆盖的条数。</summary>
    public int Updated { get; set; }

    /// <summary>检出冲突的条数。</summary>
    public int Conflicts { get; set; }

    /// <summary>推送成功的条数。</summary>
    public int Pushed { get; set; }

    /// <summary>跳过的条数（冲突或出错）。</summary>
    public int Skipped { get; set; }

    /// <summary>失败信息。</summary>
    public List<string> Errors { get; } = new();
}

/// <summary>
/// 双向同步：服务器 → 本地（拉取）、本地 → 服务器（推送）。
///
/// 冲突判定：本地改过（dirty）且服务器上的更新时间与「上次同步时记录的更新时间」
/// 不一致 —— 说明两边都动过，这时不动任何一方，标记为冲突交给人裁决。
/// </summary>
public sealed class SyncService
{
    private readonly LocalStore _store;
    private readonly SiteApiClient _api;

    public SyncService(LocalStore store, SiteApiClient api)
    {
        _store = store;
        _api = api;
    }

    /// <summary>从服务器拉取某一类内容，写入本地。</summary>
    public async Task<SyncSummary> PullAsync(
        EntityDef definition,
        IProgress<string>? progress = null,
        CancellationToken cancellationToken = default)
    {
        var summary = new SyncSummary();
        progress?.Report($"正在拉取{definition.PluralName}…");

        List<JsonElement> serverItems;
        try
        {
            serverItems = await FetchServerItemsAsync(definition, progress, cancellationToken);
        }
        catch (ApiException ex)
        {
            summary.Errors.Add($"拉取{definition.PluralName}失败：{ex.Message}");
            return summary;
        }

        summary.Fetched = serverItems.Count;

        var localItems = _store.LoadItems(definition.Type);
        var localByRemoteId = localItems
            .Where(i => !string.IsNullOrEmpty(i.RemoteId))
            .ToDictionary(i => i.RemoteId!, StringComparer.Ordinal);

        var result = new List<ContentItem>();
        var seenRemoteIds = new HashSet<string>(StringComparer.Ordinal);

        foreach (var serverItem in serverItems)
        {
            cancellationToken.ThrowIfCancellationRequested();

            var remoteId = ReadString(serverItem, definition.RemoteIdField);
            if (string.IsNullOrEmpty(remoteId))
            {
                continue;
            }

            seenRemoteIds.Add(remoteId);

            // 有单条接口就取详情：列表接口常常不含正文/详情页路径等字段，
            // 缺字段的本地副本推回去会把服务器上的值清空。
            var full = serverItem;
            if (!string.IsNullOrEmpty(definition.ItemEndpoint))
            {
                try
                {
                    full = await _api.GetAsync(
                        definition.ItemEndpoint.Replace("{id}", Uri.EscapeDataString(remoteId)),
                        cancellationToken);
                }
                catch (ApiException)
                {
                    // 取不到详情就用列表里的内容，宁可少几个字段也别整条丢掉
                    full = serverItem;
                }
            }

            var incoming = MapToLocal(definition, full, remoteId);

            if (localByRemoteId.TryGetValue(remoteId, out var existing))
            {
                var serverChanged = !string.IsNullOrEmpty(incoming.RemoteUpdatedAt)
                    && !string.IsNullOrEmpty(existing.BaseRemoteUpdatedAt)
                    && !string.Equals(incoming.RemoteUpdatedAt, existing.BaseRemoteUpdatedAt, StringComparison.Ordinal);

                if (existing.IsDirty && serverChanged)
                {
                    existing.RemoteUpdatedAt = incoming.RemoteUpdatedAt;
                    existing.Sync = SyncStatus.Conflict;
                    result.Add(existing);
                    summary.Conflicts++;
                    continue;
                }

                if (existing.IsDirty)
                {
                    // 本地改过但服务器没动 → 保留本地内容，只更新基线
                    existing.BaseRemoteUpdatedAt = incoming.RemoteUpdatedAt;
                    existing.RemoteUpdatedAt = incoming.RemoteUpdatedAt;
                    result.Add(existing);
                    continue;
                }

                incoming.BaseRemoteUpdatedAt = incoming.RemoteUpdatedAt;
                result.Add(incoming);
                summary.Updated++;
                continue;
            }

            incoming.BaseRemoteUpdatedAt = incoming.RemoteUpdatedAt;
            result.Add(incoming);
            summary.Added++;
        }

        // 服务器上已经没有、且本地也没改过的条目 → 清理掉
        foreach (var orphan in localItems)
        {
            // 本地新建（还没推出去）的草稿：result 里没有它，原样保留
            if (string.IsNullOrEmpty(orphan.RemoteId))
            {
                result.Add(orphan);
                continue;
            }

            // 服务器上还有这条：上一轮循环已经把它的最新版本放进 result 了。
            // 这里绝不能再把 localStorage 里读出来的旧副本塞回去 ——
            // SaveMany 按顺序执行，旧副本会把刚拉下来的 incoming 整条盖掉，
            // 导致「拉取永远刷新不了已有条目」（raw_json / 已知字段也一起丢）。
            if (seenRemoteIds.Contains(orphan.RemoteId!))
            {
                continue;
            }

            if (orphan.Sync == SyncStatus.Deleted)
            {
                // 本地已经标了待删除，服务器上也没有 → 两边一致，直接清掉本地副本
                _store.Remove(definition.Type, orphan.LocalId);
                continue;
            }

            if (orphan.IsDirty)
            {
                orphan.Sync = SyncStatus.Deleted;
                result.Add(orphan);
                summary.Conflicts++;
            }
            else
            {
                _store.Remove(definition.Type, orphan.LocalId);
                summary.Updated++;
            }
        }

        _store.SaveMany(result);
        progress?.Report($"{definition.PluralName}：新增 {summary.Added}，更新 {summary.Updated}，冲突 {summary.Conflicts}");
        return summary;
    }

    /// <summary>把本地改动推送到服务器。</summary>
    public async Task<SyncSummary> PushAsync(
        EntityDef definition,
        IProgress<string>? progress = null,
        CancellationToken cancellationToken = default)
    {
        var summary = new SyncSummary();
        var items = _store.LoadItems(definition.Type);

        // 横条是「整组覆盖」型：一次 PUT 整个数组
        if (!string.IsNullOrEmpty(definition.ReplaceAllEndpoint))
        {
            return await PushReplaceAllAsync(definition, items, summary, progress, cancellationToken);
        }

        foreach (var item in items)
        {
            cancellationToken.ThrowIfCancellationRequested();

            if (item.Sync == SyncStatus.Synced)
            {
                continue;
            }

            if (item.Sync == SyncStatus.Conflict)
            {
                summary.Skipped++;
                summary.Errors.Add($"「{item.Title}」存在冲突，需先手动裁决");
                continue;
            }

            if (item.Sync == SyncStatus.Deleted)
            {
                try
                {
                    if (!string.IsNullOrEmpty(item.RemoteId) && !string.IsNullOrEmpty(definition.DeleteEndpoint))
                    {
                        await _api.DeleteAsync(
                            definition.DeleteEndpoint.Replace("{id}", Uri.EscapeDataString(item.RemoteId)),
                            cancellationToken);
                    }

                    _store.Remove(definition.Type, item.LocalId);
                    summary.Pushed++;
                    progress?.Report($"已删除：{item.Title}");
                }
                catch (ApiException ex)
                {
                    summary.Skipped++;
                    summary.Errors.Add($"「{item.Title}」删除失败：{ex.Message}");
                }

                continue;
            }

            try
            {
                var payload = BuildPayload(definition, item);

                if (string.IsNullOrEmpty(item.RemoteId))
                {
                    if (string.IsNullOrEmpty(definition.CreateEndpoint))
                    {
                        summary.Skipped++;
                        continue;
                    }

                    var created = await _api.PostAsync(definition.CreateEndpoint, payload, cancellationToken);
                    var newId = ExtractId(created);
                    if (!string.IsNullOrEmpty(newId))
                    {
                        item.RemoteId = newId;
                    }

                    item.Sync = SyncStatus.Synced;
                    item.BaseRemoteUpdatedAt = item.RemoteUpdatedAt;
                    _store.Save(item);
                    summary.Pushed++;
                    progress?.Report($"已新建：{item.Title}");
                }
                else
                {
                    if (string.IsNullOrEmpty(definition.UpdateEndpoint))
                    {
                        summary.Skipped++;
                        continue;
                    }

                    await _api.PutAsync(
                        definition.UpdateEndpoint.Replace("{id}", Uri.EscapeDataString(item.RemoteId)),
                        payload,
                        cancellationToken);

                    item.Sync = SyncStatus.Synced;
                    item.BaseRemoteUpdatedAt = item.RemoteUpdatedAt;
                    _store.Save(item);
                    summary.Pushed++;
                    progress?.Report($"已更新：{item.Title}");
                }
            }
            catch (ApiException ex)
            {
                summary.Skipped++;
                summary.Errors.Add($"「{item.Title}」推送失败：{ex.Message}");
            }
        }

        progress?.Report($"{definition.PluralName}：已推送 {summary.Pushed} 条");
        return summary;
    }

    private async Task<SyncSummary> PushReplaceAllAsync(
        EntityDef definition,
        List<ContentItem> items,
        SyncSummary summary,
        IProgress<string>? progress,
        CancellationToken cancellationToken)
    {
        var alive = items
            .Where(i => i.Sync != SyncStatus.Deleted)
            .ToList();

        var payload = new Dictionary<string, object?>
        {
            [definition.ReplaceItemsKey ?? "items"] = alive.Select(i => BuildPayload(definition, i)).ToList()
        };

        try
        {
            await _api.PutAsync(definition.ReplaceAllEndpoint!, payload, cancellationToken);
            foreach (var item in alive)
            {
                item.Sync = SyncStatus.Synced;
                item.BaseRemoteUpdatedAt = item.RemoteUpdatedAt;
                _store.Save(item);
            }

            // 整组覆盖后，本地标了「待删除」的条目也要从稿库清掉
            foreach (var gone in items.Where(i => i.Sync == SyncStatus.Deleted))
            {
                _store.Remove(definition.Type, gone.LocalId);
            }

            summary.Pushed = alive.Count;
            progress?.Report($"{definition.PluralName}：已整组推送 {alive.Count} 条");
        }
        catch (ApiException ex)
        {
            summary.Skipped++;
            summary.Errors.Add($"{definition.PluralName} 整组推送失败：{ex.Message}");
        }

        return summary;
    }

    // ------------------------------------------------------------------ 取数

    private async Task<List<JsonElement>> FetchServerItemsAsync(
        EntityDef definition,
        IProgress<string>? progress,
        CancellationToken cancellationToken)
    {
        var items = new List<JsonElement>();

        if (definition.FetchThroughParent && !string.IsNullOrEmpty(definition.ParentListEndpoint))
        {
            var parents = await GetArrayAsync(definition.ParentListEndpoint, definition.ListItemsKey, cancellationToken);
            foreach (var parent in parents)
            {
                cancellationToken.ThrowIfCancellationRequested();
                var parentId = ReadString(parent, definition.ParentIdField ?? "id");
                if (string.IsNullOrEmpty(parentId))
                {
                    continue;
                }

                var childPath = definition.ChildListEndpoint!.Replace("{parentId}", Uri.EscapeDataString(parentId));
                var children = await GetArrayAsync(childPath, definition.ListItemsKey, cancellationToken);
                items.AddRange(children);
            }

            return items;
        }

        items.AddRange(await GetArrayAsync(definition.ListEndpoint, definition.ListItemsKey, cancellationToken));
        return items;
    }

    private async Task<List<JsonElement>> GetArrayAsync(
        string path,
        string? itemsKey,
        CancellationToken cancellationToken)
    {
        var body = await _api.GetAsync(path, cancellationToken);

        if (body.ValueKind == JsonValueKind.Array)
        {
            return body.EnumerateArray().ToList();
        }

        if (body.ValueKind == JsonValueKind.Object && !string.IsNullOrEmpty(itemsKey)
            && body.TryGetProperty(itemsKey, out var list) && list.ValueKind == JsonValueKind.Array)
        {
            return list.EnumerateArray().ToList();
        }

        return new List<JsonElement>();
    }

    // ------------------------------------------------------------------ 映射

    /// <summary>服务器的一条 → 本地条目。</summary>
    public static ContentItem MapToLocal(EntityDef definition, JsonElement source, string remoteId)
    {
        var item = new ContentItem
        {
            EntityType = definition.Type,
            LocalId = "srv-" + definition.Type + "-" + remoteId,
            RemoteId = remoteId,
            Sync = SyncStatus.Synced,
            LocalUpdatedAt = DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss")
        };

        foreach (var field in definition.Fields)
        {
            var key = field.ResponseKey;
            if (!source.TryGetProperty(key, out var value) || value.ValueKind == JsonValueKind.Null)
            {
                continue;
            }

            switch (field.Kind)
            {
                case FieldKind.CheckBox:
                    item.Values[field.Key] = value.ValueKind == JsonValueKind.True || value.ToString() == "1" ? "1" : "0";
                    break;

                case FieldKind.Number:
                    item.Values[field.Key] = value.ToString();
                    break;

                case FieldKind.MultiSelect:
                    item.MultiValues[field.Key] = value.ValueKind == JsonValueKind.Array
                        ? value.EnumerateArray().Select(v => v.ToString()).ToList()
                        : new List<string>();
                    break;

                case FieldKind.StringList:
                    item.Values[field.Key] = value.ValueKind == JsonValueKind.Array
                        ? string.Join("\n", value.EnumerateArray().Select(v => v.ToString()))
                        : value.ToString();
                    break;

                case FieldKind.ObjectList:
                    item.ListValues[field.Key] = value.ValueKind == JsonValueKind.Array
                        ? value.EnumerateArray().Select(e => ParseObjectEntry(field, e)).ToList()
                        : new List<KeyValueEntry>();
                    break;

                default:
                    item.Values[field.Key] = value.ValueKind == JsonValueKind.String
                        ? value.GetString() ?? string.Empty
                        : value.ToString();
                    break;
            }
        }

        item.Slug = ReadString(source, "slug");
        item.Title = definition.TitleField is null ? item.Slug : ReadString(source, definition.TitleField);
        if (string.IsNullOrEmpty(item.Title))
        {
            item.Title = definition.SubtitleField is null ? $"#{remoteId}" : ReadString(source, definition.SubtitleField);
        }

        item.Status = definition.StatusField is null ? string.Empty : ReadString(source, definition.StatusField);
        item.RemoteUpdatedAt = ReadUpdatedAt(definition, source);

        // 记录服务器给过哪些字段：产品的保存接口是全列覆盖，
        // 没给过的字段（典型是 courseLinks）回传空值等于清空。
        item.KnownFields = source.ValueKind == JsonValueKind.Object
            ? source.EnumerateObject().Select(p => p.Name).ToList()
            : new List<string>();

        item.RawJson = source.ValueKind == JsonValueKind.Object ? source.GetRawText() : string.Empty;
        return item;
    }

    /// <summary>本地条目 → 服务器请求体。</summary>
    public static Dictionary<string, object?> BuildPayload(EntityDef definition, ContentItem item)
    {
        var payload = new Dictionary<string, object?>();

        // 先铺服务器原始 JSON：桌端不认识的字段（横条的自定义字段之类）
        // 在这一轮往返里不会丢。
        if (!string.IsNullOrEmpty(item.RawJson))
        {
            try
            {
                using var document = JsonDocument.Parse(item.RawJson);
                if (document.RootElement.ValueKind == JsonValueKind.Object)
                {
                    foreach (var property in document.RootElement.EnumerateObject())
                    {
                        payload[property.Name] = property.Value.ValueKind switch
                        {
                            JsonValueKind.String => property.Value.GetString(),
                            JsonValueKind.Number => property.Value.GetDouble(),
                            JsonValueKind.True => true,
                            JsonValueKind.False => false,
                            JsonValueKind.Null => null,
                            _ => property.Value.GetRawText()
                        };
                    }
                }
            }
            catch (JsonException)
            {
                // 原始 JSON 坏了就当没有，只发已知字段
            }
        }

        foreach (var field in definition.Fields)
        {
            // 全列覆盖型实体：只回传服务器给过的字段。
            // 没给过的字段（比如 courseLinks）一旦回传空值，就会把服务器上的内容清空。
            // 本地新建的条目没有「服务器给过的字段」，此时全部字段都发。
            if (definition.FullOverwrite
                && !string.IsNullOrEmpty(item.RemoteId)
                && !item.KnownFields.Contains(field.Key))
            {
                continue;
            }

            switch (field.Kind)
            {
                case FieldKind.CheckBox:
                    payload[field.Key] = item.Values.TryGetValue(field.Key, out var flag)
                        && (flag == "1" || string.Equals(flag, "true", StringComparison.OrdinalIgnoreCase));
                    break;

                case FieldKind.Number:
                    if (item.Values.TryGetValue(field.Key, out var numberText)
                        && double.TryParse(numberText, NumberStyles.Any, CultureInfo.InvariantCulture, out var number))
                    {
                        payload[field.Key] = number;
                    }
                    else
                    {
                        payload[field.Key] = 0;
                    }

                    break;

                case FieldKind.MultiSelect:
                    payload[field.Key] = item.MultiValues.TryGetValue(field.Key, out var tags)
                        ? tags.Distinct(StringComparer.Ordinal).ToList()
                        : new List<string>();
                    break;

                case FieldKind.StringList:
                    payload[field.Key] = item.Values.TryGetValue(field.Key, out var lines) && lines is not null
                        ? lines.Split('\n', StringSplitOptions.RemoveEmptyEntries)
                            .Select(l => l.Trim())
                            .Where(l => l.Length > 0)
                            .ToList()
                        : new List<string>();
                    break;

                case FieldKind.ObjectList:
                    payload[field.Key] = item.ListValues.TryGetValue(field.Key, out var objects)
                        ? objects.Select(o => BuildObjectEntry(field, o)).ToList()
                        : new List<object>();
                    break;

                case FieldKind.KeyValueList:
                    payload[field.Key] = item.ListValues.TryGetValue(field.Key, out var pairs)
                        ? pairs.Select(p => new Dictionary<string, object?> { ["key"] = p.Key, ["value"] = p.Value }).ToList()
                        : new List<object>();
                    break;

                default:
                    payload[field.Key] = item.Values.TryGetValue(field.Key, out var text) ? text ?? string.Empty : string.Empty;
                    break;
            }
        }

        return payload;
    }

    /// <summary>
    /// 服务器的一个对象 → 本地的一行。
    /// 列的顺序按字段定义的子字段来；子字段没覆盖到的属性按原顺序追加在后面。
    /// </summary>
    private static KeyValueEntry ParseObjectEntry(FieldDef field, JsonElement element)
    {
        var entry = new KeyValueEntry();
        if (element.ValueKind != JsonValueKind.Object)
        {
            return entry;
        }

        var properties = element.EnumerateObject().ToList();
        var ordered = new List<string>();

        foreach (var subField in field.SubFields)
        {
            var property = properties.FirstOrDefault(p =>
                string.Equals(p.Name, subField.Key, StringComparison.OrdinalIgnoreCase));
            ordered.Add(property.Value.ValueKind == JsonValueKind.String
                ? property.Value.GetString() ?? string.Empty
                : property.Value.ToString());
        }

        foreach (var property in properties)
        {
            if (field.SubFields.Any(s => string.Equals(s.Key, property.Name, StringComparison.OrdinalIgnoreCase)))
            {
                continue;
            }

            ordered.Add(property.Value.ValueKind == JsonValueKind.String
                ? property.Value.GetString() ?? string.Empty
                : property.Value.ToString());
        }

        entry.Parts = ordered;
        entry.Key = ordered.Count > 0 ? ordered[0] : string.Empty;
        entry.Value = ordered.Count > 1 ? ordered[1] : string.Empty;
        return entry;
    }

    /// <summary>本地的一行 → 服务器的对象。</summary>
    private static Dictionary<string, object?> BuildObjectEntry(FieldDef field, KeyValueEntry entry)
    {
        var result = new Dictionary<string, object?>();
        var parts = entry.Parts.Count > 0
            ? entry.Parts
            : new List<string> { entry.Key, entry.Value };

        if (field.SubFields.Count == 0)
        {
            result["key"] = entry.Key;
            result["value"] = entry.Value;
            return result;
        }

        for (var index = 0; index < field.SubFields.Count; index++)
        {
            var subField = field.SubFields[index];
            var text = index < parts.Count ? parts[index] : string.Empty;
            result[subField.Key] = subField.Kind == FieldKind.Number
                ? (double.TryParse(text, NumberStyles.Any, CultureInfo.InvariantCulture, out var number) ? number : 0)
                : text;
        }

        return result;
    }

    // ------------------------------------------------------------------ 小工具

    /// <summary>读取服务器对象里的字符串字段。</summary>
    public static string ReadString(JsonElement element, string? key)
    {
        if (string.IsNullOrEmpty(key) || element.ValueKind != JsonValueKind.Object)
        {
            return string.Empty;
        }

        if (!element.TryGetProperty(key, out var value) || value.ValueKind == JsonValueKind.Null)
        {
            return string.Empty;
        }

        return value.ValueKind == JsonValueKind.String ? value.GetString() ?? string.Empty : value.ToString();
    }

    private static string ReadUpdatedAt(EntityDef definition, JsonElement element)
    {
        var candidates = new List<string>();
        if (!string.IsNullOrEmpty(definition.UpdatedAtField))
        {
            candidates.Add(definition.UpdatedAtField);
        }

        candidates.Add("updatedAt");
        candidates.Add("updated_at");

        foreach (var key in candidates)
        {
            var value = ReadString(element, key);
            if (!string.IsNullOrEmpty(value))
            {
                return value;
            }
        }

        return string.Empty;
    }

    private static string? ExtractId(JsonElement body)
    {
        if (body.ValueKind != JsonValueKind.Object)
        {
            return null;
        }

        foreach (var key in new[] { "id", "insertId", "productId", "newsId" })
        {
            if (body.TryGetProperty(key, out var value) && value.ValueKind != JsonValueKind.Null)
            {
                return value.ToString();
            }
        }

        // { success: true, id: 3 } 之外的形态：找第一个看起来像 id 的字段
        foreach (var property in body.EnumerateObject())
        {
            if (property.Name.EndsWith("Id", StringComparison.OrdinalIgnoreCase)
                && property.Value.ValueKind == JsonValueKind.Number)
            {
                return property.Value.ToString();
            }
        }

        return null;
    }
}
