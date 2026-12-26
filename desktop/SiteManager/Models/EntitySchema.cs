using System.Text.Json.Serialization;

namespace SiteManager.Models;

/// <summary>字段在编辑器里的呈现方式。</summary>
public enum FieldKind
{
    /// <summary>单行文本。</summary>
    Text,

    /// <summary>多行纯文本。</summary>
    Multiline,

    /// <summary>HTML 源码（文章正文、产品描述等）。</summary>
    Html,

    /// <summary>整数 / 数字。</summary>
    Number,

    /// <summary>开关。</summary>
    CheckBox,

    /// <summary>下拉单选。</summary>
    Select,

    /// <summary>下拉多选（标签）。</summary>
    MultiSelect,

    /// <summary>图片地址。</summary>
    Image,

    /// <summary>链接地址。</summary>
    Link,

    /// <summary>可增删的键值对列表（如价格方案、课程链接）。</summary>
    KeyValueList,

    /// <summary>字符串数组（一行一条，如功能特点、仓库地址）。</summary>
    StringList,

    /// <summary>对象数组（由子字段定义结构，如价格方案、课程链接）。</summary>
    ObjectList
}

/// <summary>下拉候选项。</summary>
public sealed class SelectOption
{
    public string Value { get; set; } = string.Empty;
    public string Label { get; set; } = string.Empty;
}

/// <summary>一个可编辑字段的定义。</summary>
public sealed class FieldDef
{
    /// <summary>字段键（同时是服务器 JSON 里的键名）。</summary>
    public string Key { get; set; } = string.Empty;

    /// <summary>界面上的显示名。</summary>
    public string Label { get; set; } = string.Empty;

    /// <summary>呈现方式。</summary>
    public FieldKind Kind { get; set; } = FieldKind.Text;

    /// <summary>是否必填。</summary>
    public bool Required { get; set; }

    /// <summary>字段下方的说明文字。</summary>
    public string? Hint { get; set; }

    /// <summary>列表页是否展示该字段。</summary>
    public bool ShowInList { get; set; }

    /// <summary>下拉候选项。</summary>
    public List<SelectOption> Options { get; set; } = new();

    /// <summary>键值对列表里每一项的「键」显示名。</summary>
    public string? KeyLabel { get; set; }

    /// <summary>键值对列表里每一项的「值」显示名。</summary>
    public string? ValueLabel { get; set; }

    /// <summary>
    /// 读取服务器返回时用的键名。
    /// 多数实体请求与响应的键名一致；产品文档这类「请求用 snake_case、
    /// 响应也是 snake_case」的就不需要改；留空即等于 <see cref="Key"/>。
    /// </summary>
    public string ResponseKey => string.IsNullOrEmpty(_responseKey) ? Key : _responseKey;

    private string _responseKey = string.Empty;

    /// <summary>设置读取响应时用的键名。</summary>
    public FieldDef WithResponseKey(string key)
    {
        _responseKey = key;
        return this;
    }

    /// <summary>对象数组的子字段结构。</summary>
    public List<SubField> SubFields { get; set; } = new();
}

/// <summary>对象数组里的一项的字段定义。</summary>
public sealed class SubField
{
    /// <summary>键名（服务器 JSON 里的键）。</summary>
    public string Key { get; set; } = string.Empty;

    /// <summary>显示名。</summary>
    public string Label { get; set; } = string.Empty;

    /// <summary>呈现方式。</summary>
    public FieldKind Kind { get; set; } = FieldKind.Text;
}

/// <summary>一类内容的完整定义：字段、接口、发布动作。</summary>
public sealed class EntityDef
{
    /// <summary>本地存储与同步用的类型标识。</summary>
    public string Type { get; set; } = string.Empty;

    /// <summary>界面显示名（单数）。</summary>
    public string DisplayName { get; set; } = string.Empty;

    /// <summary>列表页标题（复数）。</summary>
    public string PluralName { get; set; } = string.Empty;

    /// <summary>侧栏图标（Emoji，简单可靠）。</summary>
    public string Icon { get; set; } = "📄";

    /// <summary>拉取列表的接口路径（支持 {page} 占位）。</summary>
    public string ListEndpoint { get; set; } = string.Empty;

    /// <summary>读取单条的接口路径模板（{id} 占位），为空表示不支持单独读取。</summary>
    public string? ItemEndpoint { get; set; }

    /// <summary>新建的接口路径。</summary>
    public string? CreateEndpoint { get; set; }

    /// <summary>更新单条的接口路径模板（{id} 占位）。</summary>
    public string? UpdateEndpoint { get; set; }

    /// <summary>删除单条的接口路径模板（{id} 占位）。</summary>
    public string? DeleteEndpoint { get; set; }

    /// <summary>列表响应里数组所在的键（为空表示响应体本身就是数组）。</summary>
    public string? ListItemsKey { get; set; }

    /// <summary>结果里代表远端 id 的字段名。</summary>
    public string RemoteIdField { get; set; } = "id";

    /// <summary>列表主标题字段。</summary>
    public string? TitleField { get; set; }

    /// <summary>副标题字段（列表第二行）。</summary>
    public string? SubtitleField { get; set; }

    /// <summary>状态字段（draft/published）。</summary>
    public string? StatusField { get; set; }

    /// <summary>发布动作的接口模板。</summary>
    public string? PublishEndpoint { get; set; }

    /// <summary>撤稿动作的接口模板。</summary>
    public string? UnpublishEndpoint { get; set; }

    /// <summary>整组覆盖型接口（横条用）：一次提交整个数组。</summary>
    public string? ReplaceAllEndpoint { get; set; }

    /// <summary>整组覆盖时数组所在的键。</summary>
    public string? ReplaceItemsKey { get; set; }

    /// <summary>是否需要「按父级逐个拉取」（产品文档挂在产品下）。</summary>
    public bool FetchThroughParent { get; set; }

    /// <summary>父级列表接口（配合 FetchThroughParent）。</summary>
    public string? ParentListEndpoint { get; set; }

    /// <summary>父级条目到子列表的路径模板，{parentId} 占位。</summary>
    public string? ChildListEndpoint { get; set; }

    /// <summary>子条目中指向父级的字段名。</summary>
    public string? ParentIdField { get; set; }

    /// <summary>服务器条目里「最后更新时间」的键名（留空则依次尝试 updatedAt / updated_at）。</summary>
    public string? UpdatedAtField { get; set; }

    /// <summary>
    /// 该实体的保存接口是「全列覆盖」还是「按字段合并」。
    ///
    /// 产品（PUT /api/products/:id）是全列覆盖：没带的列会被写成 NULL。
    /// 课程链接（courseLinks）不在详情接口里 —— 桌面端若把它当空值回传，
    /// 服务器会当成「清空课程链接」，把管理员配好的链接全删掉。
    ///
    /// true  = 全列覆盖：只回传服务器给过的字段（本地新建的除外）
    /// false = 按字段合并：所有字段都回传
    /// </summary>
    public bool FullOverwrite { get; set; }

    /// <summary>字段定义。</summary>
    public List<FieldDef> Fields { get; set; } = new();

    /// <summary>是否支持发布 / 撤稿。</summary>
    public bool SupportsPublish => !string.IsNullOrEmpty(PublishEndpoint);

    /// <summary>按 key 找字段。</summary>
    public FieldDef? Field(string key) => Fields.FirstOrDefault(f => f.Key == key);
}

/// <summary>本地条目的同步状态。</summary>
public enum SyncStatus
{
    /// <summary>与服务器一致。</summary>
    Synced,

    /// <summary>本地新建，尚未推送。</summary>
    LocalOnly,

    /// <summary>本地改过，尚未推送。</summary>
    Modified,

    /// <summary>本地改过，同时服务器也改过 —— 需要人工裁决。</summary>
    Conflict,

    /// <summary>本地删除，尚未推送。</summary>
    Deleted
}

/// <summary>一条本地内容。</summary>
public sealed class ContentItem
{
    /// <summary>实体类型。</summary>
    [JsonPropertyName("entityType")]
    public string EntityType { get; set; } = string.Empty;

    /// <summary>本地唯一 id。</summary>
    [JsonPropertyName("localId")]
    public string LocalId { get; set; } = string.Empty;

    /// <summary>服务器 id（未推送时为空）。</summary>
    [JsonPropertyName("remoteId")]
    public string? RemoteId { get; set; }

    /// <summary>slug / 短名。</summary>
    [JsonPropertyName("slug")]
    public string Slug { get; set; } = string.Empty;

    /// <summary>标题（列表主标题）。</summary>
    [JsonPropertyName("title")]
    public string Title { get; set; } = string.Empty;

    /// <summary>状态（draft/published）。</summary>
    [JsonPropertyName("status")]
    public string Status { get; set; } = string.Empty;

    /// <summary>字段值（键为 FieldDef.Key）。</summary>
    [JsonPropertyName("values")]
    public Dictionary<string, string?> Values { get; set; } = new();

    /// <summary>下拉多选（标签）的值。</summary>
    [JsonPropertyName("multiValues")]
    public Dictionary<string, List<string>> MultiValues { get; set; } = new();

    /// <summary>
    /// 服务器返回过的字段键。
    ///
    /// 产品的保存接口是「全列覆盖」：没带过的字段回传空值会被写成 NULL。
    /// （典型：courseLinks 不在详情接口里，回传空数组等于清空课程链接。）
    /// </summary>
    [JsonPropertyName("knownFields")]
    public List<string> KnownFields { get; set; } = new();

    /// <summary>
    /// 服务器返回的原始 JSON。
    /// 推送时在它之上叠加被编辑的字段 —— 服务器上有、但桌面端不认识的字段
    /// （横条的自定义字段之类）就不会在往返中丢失。
    /// </summary>
    [JsonPropertyName("rawJson")]
    public string RawJson { get; set; } = string.Empty;

    /// <summary>键值对列表（价格方案等）的值。</summary>
    [JsonPropertyName("listValues")]
    public Dictionary<string, List<KeyValueEntry>> ListValues { get; set; } = new();

    /// <summary>同步状态。</summary>
    [JsonIgnore]
    public SyncStatus Sync { get; set; } = SyncStatus.LocalOnly;

    /// <summary>是否待推送。</summary>
    [JsonIgnore]
    public bool IsDirty => Sync is not SyncStatus.Synced;

    /// <summary>服务器上的最后更新时间（用于冲突判定）。</summary>
    [JsonPropertyName("remoteUpdatedAt")]
    public string? RemoteUpdatedAt { get; set; }

    /// <summary>上次同步时服务器的更新时间（用于冲突判定）。</summary>
    [JsonPropertyName("baseRemoteUpdatedAt")]
    public string? BaseRemoteUpdatedAt { get; set; }

    /// <summary>本地最后修改时间。</summary>
    [JsonPropertyName("localUpdatedAt")]
    public string LocalUpdatedAt { get; set; } = DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss");

    /// <summary>同步状态的中文说明。</summary>
    [JsonIgnore]
    public string SyncText => Sync switch
    {
        SyncStatus.Synced => "已同步",
        SyncStatus.LocalOnly => "本地新建",
        SyncStatus.Modified => "待推送",
        SyncStatus.Conflict => "冲突",
        SyncStatus.Deleted => "待删除",
        _ => Sync.ToString()
    };
}

/// <summary>键值对列表里的一项。</summary>
public sealed class KeyValueEntry
{
    /// <summary>第一列（键）。</summary>
    public string Key { get; set; } = string.Empty;

    /// <summary>第二列（值）。</summary>
    public string Value { get; set; } = string.Empty;

    /// <summary>
    /// 结构化字段（按 FieldDef.SubFields 的顺序）。
    /// 价格方案这类「一行多列」的对象用它承载，
    /// 避免为每个字段单独写一套子表单。
    /// </summary>
    public List<string> Parts { get; set; } = new();
}
