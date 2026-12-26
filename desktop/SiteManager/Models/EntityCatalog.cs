namespace SiteManager.Models;

/// <summary>
/// 所有可管理内容的定义。
///
/// 表驱动的意义：新增一类内容只要在这里加一条定义，
/// 列表、编辑器、��取、推送全部自动生效，不必再写一套界面。
/// </summary>
public static class EntityCatalog
{
    /// <summary>可选的分类（供下拉使用，运行时从服务器拉取后填入）。</summary>
    public static IReadOnlyList<SelectOption> CategoryOptions { get; } = new List<SelectOption>
    {
        new() { Value = "", Label = "（未分类）" }
    };

    /// <summary>全部实体定义。</summary>
    public static IReadOnlyList<EntityDef> All { get; } = new List<EntityDef>
    {
        new EntityDef
        {
            Type = "category",
            DisplayName = "分类",
            PluralName = "分类",
            Icon = "🗂",
            ListEndpoint = "/api/admin/categories",
            CreateEndpoint = "/api/admin/categories",
            UpdateEndpoint = "/api/admin/categories/{id}",
            DeleteEndpoint = "/api/admin/categories/{id}",
            ListItemsKey = "items",
            TitleField = "name",
            SubtitleField = "slug",
            Fields =
            {
                new FieldDef { Key = "name", Label = "分类名称", Required = true, ShowInList = true,
                    Hint = "显示名。产品与动态的 category 字段存的就是这个名字。" },
                new FieldDef { Key = "slug", Label = "标识 slug", ShowInList = true,
                    Hint = "唯一标识，留空由服务器生成（中文会自动转成 cat-xxxx 形式）。" },
                new FieldDef { Key = "type", Label = "适用类型", Kind = FieldKind.Select, ShowInList = true,
                    Options =
                    {
                        new SelectOption { Value = "both", Label = "产品与动态" },
                        new SelectOption { Value = "products", Label = "仅产品" },
                        new SelectOption { Value = "news", Label = "仅动态" }
                    } },
                new FieldDef { Key = "sortOrder", Label = "排序", Kind = FieldKind.Number, ShowInList = true }
            }
        },

        new EntityDef
        {
            Type = "tag",
            DisplayName = "标签",
            PluralName = "标签",
            Icon = "🏷",
            ListEndpoint = "/api/admin/tags",
            CreateEndpoint = "/api/admin/tags",
            UpdateEndpoint = "/api/admin/tags/{id}",
            DeleteEndpoint = "/api/admin/tags/{id}",
            ListItemsKey = "items",
            TitleField = "name",
            SubtitleField = "slug",
            Fields =
            {
                new FieldDef { Key = "name", Label = "标签名称", Required = true, ShowInList = true },
                new FieldDef { Key = "slug", Label = "标识 slug", ShowInList = true,
                    Hint = "唯一标识，留空由服务器生成。" }
            }
        },

        new EntityDef
        {
            Type = "product",
            DisplayName = "产品",
            PluralName = "产品",
            Icon = "📦",
            ListEndpoint = "/api/admin/products?page=1&pageSize=200",
            ItemEndpoint = "/api/admin/products/{id}",
            CreateEndpoint = "/api/products",
            UpdateEndpoint = "/api/products/{id}",
            DeleteEndpoint = "/api/products/{id}",
            PublishEndpoint = "/api/admin/products/{id}/publish",
            UnpublishEndpoint = "/api/admin/products/{id}/unpublish",
            ListItemsKey = "products",
            TitleField = "name",
            SubtitleField = "category",
            StatusField = "status",
            UpdatedAtField = "updatedAt",
            // PUT /api/products/:id 是全列覆盖：没带的列会被写成 NULL。
            // 详情接口不返回 courseLinks —— 回传空数组等于把管理员配好的课程链接全删掉，
            // 所以这里只回传服务器给过的字段。
            FullOverwrite = true,
            Fields =
            {
                new FieldDef { Key = "name", Label = "产品名称", Required = true, ShowInList = true },
                new FieldDef { Key = "shortName", Label = "短名", Required = true, ShowInList = true,
                    Hint = "唯一短名，前台详情页用它做标识。" },
                new FieldDef { Key = "category", Label = "分类", ShowInList = true,
                    Hint = "对应「分类」里定义的名称。" },
                new FieldDef { Key = "tags", Label = "标签", Kind = FieldKind.MultiSelect, ShowInList = false,
                    Hint = "多选，取值是标签的 slug。" },
                new FieldDef { Key = "version", Label = "版本", ShowInList = true },
                new FieldDef { Key = "platform", Label = "平台", ShowInList = true },
                new FieldDef { Key = "price", Label = "价格", Kind = FieldKind.Number, ShowInList = true },
                new FieldDef { Key = "featured", Label = "精选推荐", Kind = FieldKind.CheckBox, ShowInList = true },
                new FieldDef { Key = "icon", Label = "图标名", ShowInList = false },
                new FieldDef { Key = "image", Label = "主图地址", Kind = FieldKind.Image, ShowInList = false },
                new FieldDef { Key = "imageDarkBg", Label = "深色底图", Kind = FieldKind.CheckBox, ShowInList = false },
                new FieldDef { Key = "description", Label = "产品描述", Kind = FieldKind.Html, ShowInList = false },
                new FieldDef { Key = "features", Label = "功能特点", Kind = FieldKind.StringList, ShowInList = false,
                    Hint = "一行一条。" },
                new FieldDef { Key = "downloadUrl", Label = "下载地址", Kind = FieldKind.Link, ShowInList = false },
                new FieldDef { Key = "externalLink", Label = "外部链接", Kind = FieldKind.CheckBox, ShowInList = false },
                new FieldDef { Key = "detailPage", Label = "详情页路径", Kind = FieldKind.Link, ShowInList = false,
                    Hint = "留空会清空服务器上的值 —— 编辑其它字段时不要动它。" },
                new FieldDef { Key = "isCourse", Label = "课程型", Kind = FieldKind.CheckBox, ShowInList = false },
                new FieldDef { Key = "isSharedCode", Label = "共享码", Kind = FieldKind.CheckBox, ShowInList = false },
                new FieldDef { Key = "pricingTiers", Label = "价格方案", Kind = FieldKind.ObjectList, ShowInList = false,
                    Hint = "至少一条；方案名 + 时长（月）+ 价格。",
                    SubFields =
                    {
                        new SubField { Key = "label", Label = "方案名" },
                        new SubField { Key = "duration", Label = "时长(月)", Kind = FieldKind.Number },
                        new SubField { Key = "price", Label = "价格", Kind = FieldKind.Number }
                    } },
                new FieldDef { Key = "courseLinks", Label = "课程链接", Kind = FieldKind.ObjectList, ShowInList = false,
                    SubFields =
                    {
                        new SubField { Key = "platform", Label = "平台" },
                        new SubField { Key = "url", Label = "链接", Kind = FieldKind.Link }
                    } },
                new FieldDef { Key = "repoUrls", Label = "仓库地址", Kind = FieldKind.StringList, ShowInList = false,
                    Hint = "一行一个地址。" }
            }
        },

        new EntityDef
        {
            Type = "news",
            DisplayName = "动态",
            PluralName = "动态（文章）",
            Icon = "📰",
            ListEndpoint = "/api/admin/news",
            ItemEndpoint = "/api/admin/news/{id}",
            CreateEndpoint = "/api/admin/news",
            UpdateEndpoint = "/api/admin/news/{id}",
            DeleteEndpoint = "/api/admin/news/{id}",
            PublishEndpoint = "/api/admin/news/{id}/publish",
            UnpublishEndpoint = "/api/admin/news/{id}/unpublish",
            ListItemsKey = null,
            TitleField = "title",
            SubtitleField = "category",
            StatusField = "status",
            UpdatedAtField = "updated_at",
            Fields =
            {
                new FieldDef { Key = "title", Label = "标题", Required = true, ShowInList = true },
                new FieldDef { Key = "slug", Label = "链接 slug", Required = true, ShowInList = true },
                new FieldDef { Key = "category", Label = "分类", ShowInList = true },
                new FieldDef { Key = "tags", Label = "标签", Kind = FieldKind.MultiSelect, ShowInList = false,
                    Hint = "多选，取值是标签的 slug。" },
                new FieldDef { Key = "excerpt", Label = "摘要", Kind = FieldKind.Multiline, ShowInList = false },
                new FieldDef { Key = "content_html", Label = "正文（HTML）", Kind = FieldKind.Html, ShowInList = false },
                new FieldDef { Key = "cover_image", Label = "封面图", Kind = FieldKind.Image, ShowInList = false },
                new FieldDef { Key = "is_pinned", Label = "置顶", Kind = FieldKind.CheckBox, ShowInList = true },
                new FieldDef { Key = "sort_order", Label = "排序", Kind = FieldKind.Number, ShowInList = true }
            }
        },

        new EntityDef
        {
            Type = "doc",
            DisplayName = "产品文档",
            PluralName = "产品文档",
            Icon = "📘",
            // 文档挂在产品下，没有扁平列表接口 → 按产品逐个拉
            FetchThroughParent = true,
            ParentListEndpoint = "/api/admin/products?page=1&pageSize=200",
            ParentIdField = "id",
            ChildListEndpoint = "/api/admin/products/{parentId}/docs",
            ListItemsKey = null,
            ItemEndpoint = "/api/admin/docs/{id}",
            CreateEndpoint = "/api/admin/products/{parentId}/docs",
            UpdateEndpoint = "/api/admin/docs/{id}",
            DeleteEndpoint = "/api/admin/docs/{id}",
            PublishEndpoint = "/api/admin/docs/{id}/publish",
            UnpublishEndpoint = "/api/admin/docs/{id}/unpublish",
            TitleField = "title",
            SubtitleField = "slug",
            StatusField = "status",
            UpdatedAtField = "updated_at",
            // PUT /api/admin/docs/:id 也会整列覆盖 title/slug/content_html/excerpt/sort_order
            FullOverwrite = true,
            Fields =
            {
                new FieldDef { Key = "title", Label = "文档标题", Required = true, ShowInList = true },
                new FieldDef { Key = "slug", Label = "链接 slug", Required = true, ShowInList = true },
                new FieldDef { Key = "product_id", Label = "所属产品 ID", ShowInList = true, Required = true,
                    Hint = "数字 —— 该文档挂在哪个产品下。" },
                new FieldDef { Key = "excerpt", Label = "摘要", Kind = FieldKind.Multiline, ShowInList = false },
                new FieldDef { Key = "content_html", Label = "正文（HTML）", Kind = FieldKind.Html, ShowInList = false },
                new FieldDef { Key = "sort_order", Label = "排序", Kind = FieldKind.Number, ShowInList = true }
            }
        },

        new EntityDef
        {
            Type = "faq",
            DisplayName = "FAQ",
            PluralName = "常见问题",
            Icon = "❓",
            ListEndpoint = "/api/faqs",
            CreateEndpoint = "/api/faqs",
            UpdateEndpoint = "/api/faqs/{id}",
            DeleteEndpoint = "/api/faqs/{id}",
            ListItemsKey = null,
            TitleField = "question",
            SubtitleField = "sortOrder",
            UpdatedAtField = "updatedAt",
            Fields =
            {
                new FieldDef { Key = "question", Label = "问题", Required = true, ShowInList = true },
                new FieldDef { Key = "answer", Label = "答案", Kind = FieldKind.Multiline, Required = true, ShowInList = false },
                new FieldDef { Key = "sortOrder", Label = "排序", Kind = FieldKind.Number, ShowInList = true }
            }
        },

        new EntityDef
        {
            Type = "banner",
            DisplayName = "横条",
            PluralName = "首页横条",
            Icon = "🖼",
            ListEndpoint = "/api/admin/banners",
            ListItemsKey = "items",
            // 横条是一个整组覆盖的数组，没有单条增删改接口
            ReplaceAllEndpoint = "/api/admin/banners",
            ReplaceItemsKey = "items",
            TitleField = "title",
            SubtitleField = "image",
            Fields =
            {
                new FieldDef { Key = "title", Label = "标题", ShowInList = true },
                new FieldDef { Key = "image", Label = "图片地址", Kind = FieldKind.Image, Required = true, ShowInList = true,
                    Hint = "站内路径（/uploads/...）或 http(s) 开头。" },
                new FieldDef { Key = "link", Label = "跳转链接", Kind = FieldKind.Link, ShowInList = false },
                new FieldDef { Key = "description", Label = "描述", Kind = FieldKind.Multiline, ShowInList = false }
            }
        }
    };

    /// <summary>按类型取定义。</summary>
    public static EntityDef? Find(string type) => All.FirstOrDefault(e => e.Type == type);
}
