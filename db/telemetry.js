'use strict';

/**
 * 遥测数据与设备心跳。
 *
 * 由 db.js 拆分而来；对外 API 统一由 db/index.js 聚合，调用方无需改动。
 */

const { getPool, query } = require('./pool');

async function addTelemetry(data) {
  const { deviceId, appName, appVersion, firstSeen, events, platform, osVersion, clientIp, userAgent } = data;
  const eventsJson = Array.isArray(events) ? JSON.stringify(events) : events;
  await getPool().query(
    "INSERT INTO telemetry (device_id, app_name, app_version, first_seen, events, platform, os_version, client_ip, user_agent) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
    [deviceId, appName, appVersion || '', firstSeen ? new Date(firstSeen) : null, eventsJson || '[]', platform || '', osVersion || '', clientIp || '', userAgent || '']
  );
  return { success: true };
}

/**
 * 遥测 events 列（text，存 JSON）的安全解析。
 *
 * 历史上被写坏过一次就会让整个列表接口 500 —— 单条坏数据不该拖垮整页。
 *
 * @param {unknown} raw
 * @returns {Array<*>}
 */
function parseEvents(raw) {
  if (!raw) return [];
  if (typeof raw === 'object') return Array.isArray(raw) ? raw : [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch (err) {
    console.error('[telemetry] events 字段不是合法 JSON，已按空数组处理:', err.message);
    return [];
  }
}

/**
 * telemetry 行 → 对外结构（列表与单条查询共用，避免两处口径漂移）。
 *
 * @param {object} row
 * @returns {object}
 */
function mapTelemetryRow(row) {
  return {
    id: row.id,
    deviceId: row.device_id,
    appName: row.app_name,
    appVersion: row.app_version,
    firstSeen: row.first_seen,
    events: parseEvents(row.events),
    platform: row.platform,
    osVersion: row.os_version,
    clientIp: row.client_ip,
    userAgent: row.user_agent,
    createdAt: row.created_at,
    enrichedExpireDate: row.enriched_expire_date,
    enrichedIsExpired: row.enriched_is_expired
  };
}

/** 遥测列表的 JOIN 片段（列表与单条查询共用，保证富化口径一致）。 */
const TELEMETRY_ENRICH_JOINS = `
     LEFT JOIN activations a
       ON a.mac_address = t.device_id
       AND a.software_name = t.app_name
     LEFT JOIN products p ON p.short_name = t.app_name
     LEFT JOIN user_software_status uss
       ON uss.user_name = a.user_name
       AND uss.software_short_name = p.short_name`;

async function getAllTelemetry(limit = 100, offset = 0) {
  const safeLimit = Math.min(1000, Math.max(1, parseInt(limit, 10) || 100));
  const safeOffset = Math.max(0, parseInt(offset, 10) || 0);
  const [rows] = await getPool().query(
    `SELECT t.*,
            uss.expire_date AS enriched_expire_date,
            CASE
              WHEN uss.expire_date IS NULL THEN NULL
              WHEN uss.expire_date > NOW() THEN 0
              ELSE 1
            END AS enriched_is_expired
     FROM telemetry t
     ${TELEMETRY_ENRICH_JOINS}
     ORDER BY t.created_at DESC
     LIMIT ? OFFSET ?`,
    [safeLimit, safeOffset]
  );
  return rows.map(mapTelemetryRow);
}

/**
 * 单条遥测记录。
 *
 * @param {number|string} id
 * @returns {Promise<object|null>} 不存在时返回 null
 */
async function getTelemetryById(id) {
  const parsedId = parseInt(id, 10);
  if (!Number.isFinite(parsedId) || parsedId <= 0) return null;
  const [rows] = await getPool().query(
    `SELECT t.*,
            uss.expire_date AS enriched_expire_date,
            CASE
              WHEN uss.expire_date IS NULL THEN NULL
              WHEN uss.expire_date > NOW() THEN 0
              ELSE 1
            END AS enriched_is_expired
     FROM telemetry t
     ${TELEMETRY_ENRICH_JOINS}
     WHERE t.id = ?
     LIMIT 1`,
    [parsedId]
  );
  if (rows.length === 0) return null;
  return mapTelemetryRow(rows[0]);
}

async function getTelemetryCount() {
  const [rows] = await getPool().query("SELECT COUNT(*) as c FROM telemetry");
  return rows[0].c;
}

async function getTelemetryStats() {
  const [aggRows] = await getPool().query(
    `SELECT
       COUNT(*) AS total,
       SUM(CASE WHEN created_at > DATE_SUB(NOW(), INTERVAL 24 HOUR) THEN 1 ELSE 0 END) AS last24h,
       COUNT(DISTINCT app_name) AS total_software,
       COUNT(DISTINCT device_id) AS total_clients,
       COUNT(DISTINCT client_ip) AS total_ips,
       SUM(CASE WHEN DATE(created_at) = CURDATE() THEN 1 ELSE 0 END) AS today_records
     FROM telemetry`
  );
  const [byApp] = await getPool().query(
    `SELECT app_name, COUNT(*) as c FROM telemetry GROUP BY app_name ORDER BY c DESC`
  );
  const [byPlatform] = await getPool().query(
    `SELECT platform, COUNT(*) as c FROM telemetry GROUP BY platform ORDER BY c DESC`
  );
  const r = aggRows[0];
  return {
    total: r.total || 0,
    last24h: Number(r.last24h) || 0,
    totalSoftware: r.total_software || 0,
    totalClients: r.total_clients || 0,
    totalIps: r.total_ips || 0,
    todayRecords: Number(r.today_records) || 0,
    byApp,
    byPlatform
  };
}

async function deleteTelemetry(id) {
  await getPool().query("DELETE FROM telemetry WHERE id = ?", [id]);
  return { success: true };
}

async function heartbeatDevice(softwareShortName, macAddress) {
  await getPool().query(
    "UPDATE device_software_expire SET last_heartbeat_at = NOW(), updated_at = NOW() WHERE software_short_name = ? AND mac_address = ?",
    [softwareShortName, macAddress]
  );
  const [rows] = await getPool().query(
    "SELECT * FROM device_software_expire WHERE software_short_name = ? AND mac_address = ? ORDER BY id",
    [softwareShortName, macAddress]
  );
  const now = new Date();
  return rows.map(r => {
    const exp = r.expire_date ? new Date(r.expire_date) : null;
    const isExpired = exp ? exp < now : null;
    const remainingDays = exp ? Math.ceil((exp - now) / 86400000) : null;
    return {
      id: r.id,
      softwareName: r.software_name,
      softwareShortName: r.software_short_name,
      macAddress: r.mac_address,
      isInstalled: !!r.is_installed,
      isActivated: !!r.is_activated,
      installDate: r.install_date,
      registerDate: r.register_date,
      activateDate: r.activate_date,
      lastActivateDate: r.last_activate_date,
      activationDuration: r.activation_duration,
      expireDate: r.expire_date,
      activationKey: r.activation_key,
      userEmail: r.user_email,
      userName: r.user_name,
      organization: r.organization,
      status: r.status,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
      lastHeartbeatAt: r.last_heartbeat_at,
      isExpired,
      remainingDays
    };
  });
}

async function clearTelemetry() {
  await getPool().query("TRUNCATE TABLE telemetry");
  return { success: true };
}

module.exports = {
  addTelemetry,
  getAllTelemetry,
  getTelemetryById,
  getTelemetryCount,
  getTelemetryStats,
  deleteTelemetry,
  clearTelemetry,
  heartbeatDevice
};
