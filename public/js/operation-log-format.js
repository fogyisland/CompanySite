/**
 * 操作日志格式化 —— 把数据库里的原始操作码（PRODUCT_UPDATE 等）与英文详情
 * 翻译成后台列表可直接阅读的中文描述。
 *
 * 历史记录（旧版本写入的英文 details / 乱码产品名）与今后新写入的记录都要能正确显示，
 * 所以这里只做展示层解析，不改数据库。无法识别的记录会原样保留，不会丢信息。
 *
 * 用法：
 *   OperationLogFormat.label('PRODUCT_UPDATE')             // '修改产品'
 *   OperationLogFormat.tone('PRODUCT_DELETE')              // 'danger'
 *   OperationLogFormat.formatTarget('PRODUCT_UPDATE', '4') // '产品 #4'
 *   OperationLogFormat.formatDetails('PRODUCT_UPDATE', 'Updated product: xxx, Price: 0')
 *   OperationLogFormat.filterGroups()                      // [{ label, options: [{ value, label }] }]
 */
(function (root, factory) {
  'use strict';

  var api = factory();

  // 浏览器里挂到 window 供页面脚本使用；Node 里导出给单元测试使用。
  if (typeof module === 'object' && module && module.exports) {
    module.exports = api;
  }
  if (root) {
    root.OperationLogFormat = api;
  }
})(typeof window !== 'undefined' ? window : (typeof globalThis !== 'undefined' ? globalThis : null), function () {
  'use strict';

  var REPLACEMENT_CHAR = '\uFFFD';

  /**
   * 操作码字典。
   * tone 对应 admin.css 的 .badge-success / .badge-info / .badge-warning / .badge-danger / .badge-neutral。
   * targetKind 决定「操作对象」列的展示前缀。
   */
  var ACTIONS = {
    PRODUCT_CREATE: { label: '新建产品', tone: 'success', targetKind: 'product' },
    PRODUCT_UPDATE: { label: '修改产品', tone: 'info', targetKind: 'product' },
    PRODUCT_DELETE: { label: '删除产品', tone: 'danger', targetKind: 'product' },
    PRODUCT_BATCH_DELETE: { label: '批量删除产品', tone: 'danger', targetKind: 'batch' },
    PRODUCT_BATCH_EDIT: { label: '批量修改产品', tone: 'warning', targetKind: 'batch' },
    PRODUCT_BATCH_STATUS: { label: '批量上下架产品', tone: 'warning', targetKind: 'batch' },
    PRODUCT_BATCH_IMPORT: { label: '批量导入产品', tone: 'success', targetKind: 'batch' },
    SETTINGS_UPDATE: { label: '修改网站设置', tone: 'info', targetKind: 'settings' },
    BANNERS_UPDATE: { label: '修改首页横条', tone: 'info', targetKind: 'banners' },
    CATEGORY_CREATE: { label: '新建分类', tone: 'success', targetKind: 'category' },
    CATEGORY_UPDATE: { label: '修改分类', tone: 'info', targetKind: 'category' },
    CATEGORY_DELETE: { label: '删除分类', tone: 'danger', targetKind: 'category' },
    TAG_CREATE: { label: '新建标签', tone: 'success', targetKind: 'tag' },
    TAG_UPDATE: { label: '修改标签', tone: 'info', targetKind: 'tag' },
    TAG_DELETE: { label: '删除标签', tone: 'danger', targetKind: 'tag' },
    ORDER_GENERATE_CODE: { label: '生成订单验证码', tone: 'success', targetKind: 'order' },
    ORDER_GENERATE_CODES: { label: '生成激活码', tone: 'success', targetKind: 'order' },
    ACTIVATE: { label: '软件激活', tone: 'success', targetKind: 'none' },
    ACTIVATE_ATTEMPT: { label: '尝试激活', tone: 'neutral', targetKind: 'none' },
    ACTIVATE_FAILED: { label: '激活失败', tone: 'danger', targetKind: 'none' }
  };

  /** 设置项字段名 → 中文（历史日志里是英文字段名）。 */
  var SETTING_FIELD_LABELS = {
    companyName: '公司名称',
    description: '网站描述',
    banners: '首页横条',
    adminEmail: '管理员邮箱',
    wechatId: '微信号',
    email: '联系邮箱',
    siteTheme: '站点主题',
    aiConfig: 'AI 配置',
    ai: 'AI 配置',
    carddav: 'CardDAV 配置',
    carddavConfig: 'CardDAV 配置',
    httpPort: 'HTTP 端口',
    httpsPort: 'HTTPS 端口',
    logo: '网站 Logo',
    favicon: '站点图标'
  };

  /** 批量修改产品 JSON 里的字段名 → 中文。 */
  var BATCH_EDIT_FIELD_LABELS = {
    category: '分类',
    featured: '推荐',
    status: '状态',
    price: '价格',
    isCourse: '课程型',
    isSharedCode: '共享代码',
    platform: '平台',
    version: '版本'
  };

  /**
   * 「操作类型」下拉框的分组定义。
   * value 以 * 结尾表示前缀匹配（如 PRODUCT_* = 全部产品操作），否则精确匹配。
   */
  var FILTER_GROUP_DEFS = [
    {
      label: '产品管理',
      options: [
        { value: 'PRODUCT_*', label: '全部产品操作' },
        { value: 'PRODUCT_CREATE' },
        { value: 'PRODUCT_UPDATE' },
        { value: 'PRODUCT_DELETE' },
        { value: 'PRODUCT_BATCH_*', label: '全部批量产品操作' },
        { value: 'PRODUCT_BATCH_IMPORT' },
        { value: 'PRODUCT_BATCH_EDIT' },
        { value: 'PRODUCT_BATCH_STATUS' },
        { value: 'PRODUCT_BATCH_DELETE' }
      ]
    },
    {
      label: '订单管理',
      options: [
        { value: 'ORDER_*', label: '全部订单操作' },
        { value: 'ORDER_GENERATE_CODE' },
        { value: 'ORDER_GENERATE_CODES' }
      ]
    },
    {
      label: '网站设置',
      options: [
        { value: 'SETTINGS_UPDATE' },
        { value: 'BANNERS_UPDATE' }
      ]
    },
    {
      label: '内容管理',
      options: [
        { value: 'CATEGORY_*', label: '全部分类操作' },
        { value: 'CATEGORY_CREATE' },
        { value: 'CATEGORY_UPDATE' },
        { value: 'CATEGORY_DELETE' },
        { value: 'TAG_*', label: '全部标签操作' },
        { value: 'TAG_CREATE' },
        { value: 'TAG_UPDATE' },
        { value: 'TAG_DELETE' }
      ]
    },
    {
      label: '软件激活',
      options: [
        { value: 'ACTIVATE*', label: '全部激活操作' },
        { value: 'ACTIVATE' },
        { value: 'ACTIVATE_ATTEMPT' },
        { value: 'ACTIVATE_FAILED' }
      ]
    }
  ];

  /**
   * 操作码归一化：去空白、转大写。
   *
   * @param {*} action
   * @returns {string}
   */
  function normalizeAction(action) {
    return String(action === null || action === undefined ? '' : action).trim().toUpperCase();
  }

  /**
   * @param {*} action
   * @returns {{label: string, tone: string, targetKind: string}|null}
   */
  function getMeta(action) {
    return ACTIONS[normalizeAction(action)] || null;
  }

  /** 操作码 → 中文名称；未登记的操作码原样显示，不隐藏信息。 */
  function label(action) {
    var meta = getMeta(action);
    if (meta) return meta.label;
    return normalizeAction(action) || '未知操作';
  }

  /** 操作码 → 徽标色调。 */
  function tone(action) {
    var meta = getMeta(action);
    return meta ? meta.tone : 'neutral';
  }

  /**
   * 拆分乱码文本：历史记录在旧版本里被写成了 U+FFFD，直接展示是一串问号菱形。
   * 去掉损坏字符后保留仍可读的部分（例如 "-001"），并标记 isGarbled。
   *
   * @param {*} raw
   * @returns {{text: string, isGarbled: boolean}}
   */
  function splitGarbled(raw) {
    var text = String(raw === null || raw === undefined ? '' : raw).trim();
    if (text.indexOf(REPLACEMENT_CHAR) === -1) {
      return { text: text, isGarbled: false };
    }
    var cleaned = text.replace(/\uFFFD+/g, '').replace(/\s+/g, ' ').trim();
    return { text: cleaned, isGarbled: true };
  }

  /**
   * 把产品名/分类名包进书名号，并标注早期乱码记录。
   */
  function quoteName(raw) {
    var info = splitGarbled(raw);
    if (info.isGarbled) {
      return '「' + (info.text || '名称已损坏') + '」（早期记录乱码）';
    }
    return '「' + (info.text || '未命名') + '」';
  }

  /** 通用乱码清理：无法解析的详情里出现 U+FFFD 时替换成可读标注。 */
  function fixGarbledText(raw) {
    var text = String(raw === null || raw === undefined ? '' : raw).trim();
    if (text.indexOf(REPLACEMENT_CHAR) === -1) return text;
    return text.replace(/\uFFFD+/g, '（乱码）');
  }

  /**
   * 价格文本：0 显示「价格 ¥0」，undefined/null/空不显示价格。
   */
  function formatPrice(raw) {
    var text = String(raw === null || raw === undefined ? '' : raw).trim();
    if (!text || /^(undefined|null|nan)$/i.test(text)) return '';
    if (/^-?\d+(?:\.\d+)?$/.test(text)) return '价格 ¥' + text;
    return '价格 ' + text;
  }

  /**
   * 历史英文详情：Created/Updated product: NAME, Price: PRICE → 中文。
   * 中文详情（新版本写入）直接返回空串，由调用方兜底原样显示。
   */
  function formatProductMutation(verb, raw) {
    var match = raw.match(/^(?:Created|Updated) product:\s*([\s\S]*),\s*Price:\s*([\s\S]*)$/i);
    if (!match) return '';
    var priceText = formatPrice(match[2]);
    return verb + quoteName(match[1]) + (priceText ? '，' + priceText : '');
  }

  /** 历史英文详情：Deleted product: NAME → 中文。 */
  function formatDeletedProduct(raw) {
    var match = raw.match(/^Deleted product:\s*([\s\S]*)$/i);
    if (!match) return '';
    return '删除产品' + quoteName(match[1]);
  }

  /** 历史英文详情：Updated settings: field1, field2 → 中文字段名。 */
  function formatSettingsDetail(raw) {
    var match = raw.match(/^Updated settings:\s*([\s\S]*)$/i);
    if (!match) return '';
    var fields = String(match[1] || '')
      .split(',')
      .map(function (item) { return item.trim(); })
      .filter(function (item) { return item.length > 0; });
    if (!fields.length) return '修改网站设置';
    var names = fields.map(function (field) { return SETTING_FIELD_LABELS[field] || field; });
    return '修改网站设置：' + names.join('、');
  }

  /** 批量删除：Batch deleted N products, blocked M → 中文。 */
  function formatBatchDelete(raw) {
    var match = raw.match(/^Batch deleted (\d+) products?, blocked (\d+)/i);
    if (!match) return '';
    return '批量删除产品：已删除 ' + match[1] + ' 个，跳过 ' + match[2] + ' 个';
  }

  /** 批量修改 JSON 字段值 → 可读文本。 */
  function formatBatchValue(value) {
    if (value === true) return '是';
    if (value === false) return '否';
    if (value === null || value === undefined) return '空';
    if (typeof value === 'number') return String(value);
    if (typeof value === 'object') {
      try {
        return JSON.stringify(value);
      } catch (error) {
        console.error('[operation-log-format] 序列化批量修改字段失败:', error);
        return '（无法显示）';
      }
    }
    var info = splitGarbled(String(value));
    if (info.isGarbled) {
      return info.text ? '（乱码：' + info.text + '）' : '（名称乱码）';
    }
    return info.text;
  }

  /** 批量修改：Batch edited N products: {json} → 中文字段。 */
  function formatBatchEdit(raw) {
    var match = raw.match(/^Batch edited (\d+) products?:?\s*([\s\S]*)$/i);
    if (!match) return '';
    var count = match[1];
    var rest = match[2].trim();
    if (!rest) return '批量修改 ' + count + ' 个产品';

    var parsed = null;
    try {
      parsed = JSON.parse(rest);
    } catch (error) {
      // 不是合法 JSON（或被截断），退回原文展示，不让整行渲染失败。
      return '批量修改 ' + count + ' 个产品：' + fixGarbledText(rest);
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return '批量修改 ' + count + ' 个产品：' + fixGarbledText(rest);
    }

    var parts = Object.keys(parsed).map(function (key) {
      var title = BATCH_EDIT_FIELD_LABELS[key] || key;
      return title + '=' + formatBatchValue(parsed[key]);
    });
    if (!parts.length) return '批量修改 ' + count + ' 个产品';
    return '批量修改 ' + count + ' 个产品：' + parts.join('，');
  }

  /** 批量上下架：Batch status enabled/disabled N products → 中文。 */
  function formatBatchStatus(raw) {
    var match = raw.match(/^Batch status (enabled|disabled) (\d+) products?/i);
    if (!match) return '';
    var verb = match[1].toLowerCase() === 'enabled' ? '批量上架' : '批量下架';
    return verb + ' ' + match[2] + ' 个产品';
  }

  /** 批量导入：Imported N products, skipped M → 中文。 */
  function formatBatchImport(raw) {
    var match = raw.match(/^Imported (\d+) products?, skipped (\d+)/i);
    if (!match) return '';
    return '批量导入产品：导入 ' + match[1] + ' 个，跳过 ' + match[2] + ' 个';
  }

  /** 订单：Generated verification code / activation codes for order #N → 中文。 */
  function formatOrderDetail(raw) {
    var verification = raw.match(/^Generated verification code for order #(\d+)/i);
    if (verification) return '为订单 #' + verification[1] + ' 生成订单验证码';
    var activation = raw.match(/^Generated activation codes for order #(\d+)/i);
    if (activation) return '为订单 #' + activation[1] + ' 生成激活码';
    return '';
  }

  /** 分类 / 标签：Category|Tag #ID (name / slug) → 中文。 */
  function formatTaxonomyDetail(raw, kindLabel) {
    var match = raw.match(/^(?:Category|Tag) #(\d+) \(([\s\S]*)\)$/);
    if (!match) return '';
    var id = match[1];
    var parts = match[2].split(' / ');
    var name = parts[0];
    var slug = parts.length > 1 ? parts.slice(1).join(' / ') : '';
    var extras = [];
    if (slug) extras.push('别名 ' + slug);
    extras.push('ID #' + id);
    return kindLabel + quoteName(name) + '（' + extras.join('，') + '）';
  }

  /** 横条：Banners: N 条 → 中文。 */
  function formatBannersDetail(raw) {
    var match = raw.match(/^Banners:\s*(\d+)/i);
    if (!match) return '';
    return '共 ' + match[1] + ' 条横条';
  }

  /**
   * 操作对象列：把裸 ID 加上类型前缀（4 → 产品 #4，website → 网站设置）。
   *
   * @param {*} action
   * @param {*} target
   * @returns {string}
   */
  function formatTarget(action, target) {
    var meta = getMeta(action);
    if (!meta) {
      if (target === null || target === undefined || String(target).trim() === '') return '—';
      return String(target);
    }

    var raw = target === null || target === undefined ? '' : String(target).trim();
    switch (meta.targetKind) {
      case 'product':
        return raw ? '产品 #' + raw : '产品';
      case 'settings':
        if (!raw || raw === 'website') return '网站设置';
        return raw;
      case 'banners':
        return '首页横条';
      case 'order':
        return raw ? '订单 #' + raw : '订单';
      case 'category':
        return raw ? '分类 #' + raw : '分类';
      case 'tag':
        return raw ? '标签 #' + raw : '标签';
      case 'batch':
        return raw ? '产品 #' + raw : '批量操作';
      default:
        return raw || '—';
    }
  }

  /**
   * 详情列：把英文详情解析成中文句子；解析不了的中文/未知详情原样返回。
   *
   * @param {*} action
   * @param {*} details
   * @returns {string}
   */
  function formatDetails(action, details) {
    var raw = String(details === null || details === undefined ? '' : details).trim();
    if (!raw) return '';

    var code = normalizeAction(action);
    var text = '';
    switch (code) {
      case 'PRODUCT_CREATE':
        text = formatProductMutation('新建产品', raw);
        break;
      case 'PRODUCT_UPDATE':
        text = formatProductMutation('修改产品', raw);
        break;
      case 'PRODUCT_DELETE':
        text = formatDeletedProduct(raw);
        break;
      case 'SETTINGS_UPDATE':
        text = formatSettingsDetail(raw);
        break;
      case 'PRODUCT_BATCH_DELETE':
        text = formatBatchDelete(raw);
        break;
      case 'PRODUCT_BATCH_EDIT':
        text = formatBatchEdit(raw);
        break;
      case 'PRODUCT_BATCH_STATUS':
        text = formatBatchStatus(raw);
        break;
      case 'PRODUCT_BATCH_IMPORT':
        text = formatBatchImport(raw);
        break;
      case 'ORDER_GENERATE_CODE':
      case 'ORDER_GENERATE_CODES':
        text = formatOrderDetail(raw);
        break;
      case 'CATEGORY_CREATE':
      case 'CATEGORY_UPDATE':
      case 'CATEGORY_DELETE':
        text = formatTaxonomyDetail(raw, '分类');
        break;
      case 'TAG_CREATE':
      case 'TAG_UPDATE':
      case 'TAG_DELETE':
        text = formatTaxonomyDetail(raw, '标签');
        break;
      case 'BANNERS_UPDATE':
        text = formatBannersDetail(raw);
        break;
      default:
        text = '';
    }
    return text || fixGarbledText(raw);
  }

  /**
   * 操作类型过滤匹配：与后端 SQL 语义保持一致。
   * filter 以 * 结尾表示前缀匹配，否则精确匹配。
   *
   * @param {*} filterValue
   * @param {*} action
   * @returns {boolean}
   */
  function matchesAction(filterValue, action) {
    var filter = normalizeAction(filterValue);
    if (!filter) return true;
    var code = normalizeAction(action);
    if (filter.charAt(filter.length - 1) === '*') {
      return code.indexOf(filter.slice(0, -1)) === 0;
    }
    return code === filter;
  }

  /**
   * 生成「操作类型」下拉框的分组选项（标签统一从 ACTIONS 取，避免两处文案漂移）。
   */
  function filterGroups() {
    return FILTER_GROUP_DEFS.map(function (group) {
      return {
        label: group.label,
        options: group.options.map(function (option) {
          return {
            value: option.value,
            label: option.label || label(option.value)
          };
        })
      };
    });
  }

  return {
    ACTIONS: ACTIONS,
    normalizeAction: normalizeAction,
    label: label,
    tone: tone,
    formatTarget: formatTarget,
    formatDetails: formatDetails,
    matchesAction: matchesAction,
    filterGroups: filterGroups
  };
});