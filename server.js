const dotenv = require('dotenv');
dotenv.config();

const express = require('express');
const cors = require('cors');
const bodyParser = require('body-parser');
const fetch = require('node-fetch');
const path = require('path');
const fs = require('fs');

const app = express();
app.use(cors());
app.use(bodyParser.json());

// ===== 飞书配置 =====
const FEISHU_APP_ID = (process.env.FEISHU_APP_ID || 'cli_aab2676a053e5bc4').trim();
const FEISHU_APP_SECRET = (process.env.FEISHU_APP_SECRET || '').trim();
const BASE_TOKEN = 'DrEbbbsTFaPbgtsrqgmcxZAAnZf';
const TABLE_ORDER = 'tblhSfgPbdWASvmB';   // 采购订单
const TABLE_ITEM  = 'tbldqP8Gegacb2OZ';   // 采购项目

let accessToken = '';
let tokenExpireAt = 0;

// 带重试机制的 HTTP 请求（解决海外服务器访问飞书 API 不稳定问题）
async function fetchWithRetry(url, opts, maxRetries = 5) {
  let lastError;
  for (let attempt = 0; attempt < maxRetries; attempt++) {
    try {
      if (attempt > 0) {
        const delay = 1000 * attempt;  // 递增等待：1s, 2s, 3s, 4s
        console.log(`[Retry ${attempt}/${maxRetries}] ${opts.method || 'GET'} ${url} — waiting ${delay}ms`);
        await new Promise(r => setTimeout(r, delay));
      }
      const res = await fetch(url, { ...opts, timeout: 30000 });
      if (!res.ok && res.status !== 200) {
        throw new Error(`HTTP ${res.status}: ${res.statusText}`);
      }
      const text = await res.text();
      try {
        return JSON.parse(text);
      } catch (parseErr) {
        throw new Error('Invalid JSON response: ' + text.substring(0, 200));
      }
    } catch (e) {
      lastError = e;
      console.error(`[Attempt ${attempt + 1}/${maxRetries}] Error: ${e.message}`);
    }
  }
  throw lastError || new Error('Max retries reached');
}

// 获取 tenant_access_token（带重试）
async function getAccessToken() {
  if (accessToken && Date.now() < tokenExpireAt) return accessToken;
  console.log('[Token] Requesting new access token...');
  const data = await fetchWithRetry('https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ app_id: FEISHU_APP_ID, app_secret: FEISHU_APP_SECRET })
  });
  if (data.code === 0) {
    accessToken = data.tenant_access_token;
    tokenExpireAt = Date.now() + (data.expire - 60) * 1000;
    console.log('[Token] Token obtained successfully');
    return accessToken;
  }
  throw new Error('Failed to get access token: ' + JSON.stringify(data));
}

// 通用飞书 Bitable API 请求（带重试）
async function feishuRequest(method, path, body) {
  const token = await getAccessToken();
  const url = 'https://open.feishu.cn/open-apis/bitable/v1/apps/' + BASE_TOKEN + path;
  const opts = {
    method,
    headers: {
      'Authorization': 'Bearer ' + token,
      'Content-Type': 'application/json'
    }
  };
  if (body) opts.body = JSON.stringify(body);
  return fetchWithRetry(url, opts);
}

// 从飞书字段值中提取文本
function getFieldText(fieldValue) {
  if (!fieldValue && fieldValue !== 0) return '';
  if (typeof fieldValue === 'string') return fieldValue;
  if (typeof fieldValue === 'number') return String(fieldValue);
  if (Array.isArray(fieldValue) && fieldValue.length > 0) {
    if (fieldValue[0].text) return String(fieldValue[0].text);
    if (fieldValue[0].name) return String(fieldValue[0].name);
    if (fieldValue[0].record_id) return String(fieldValue[0].record_id);
  }
  return String(fieldValue);
}

// 日期字段：飞书返回时间戳(ms)，转为 yyyy-MM-dd
function formatDate(ms) {
  if (!ms) return '';
  const n = Number(ms);
  if (isNaN(n)) return String(ms);
  const d = new Date(n);
  const y = d.getFullYear();
  const m = String(d.getMonth()+1).padStart(2,'0');
  const day = String(d.getDate()).padStart(2,'0');
  return y + '-' + m + '-' + day;
}

// ===== 订单 API =====

// GET /api/orders
app.get('/api/orders', async (req, res) => {
  try {
    const data = await feishuRequest('GET', '/tables/' + TABLE_ORDER + '/records?page_size=500');
    const orders = (data.data?.items || []).map(r => {
      const f = r.fields;
      return {
        recordId: r.record_id,
        id: getFieldText(f['订单编号']) || r.record_id,
        name: getFieldText(f['订单名称']) || '',
        dept: getFieldText(f['申请部门']) || '',
        owner: getFieldText(f['订单负责人']) || '',
        date: formatDate(f['下单日期']),
        deadline: formatDate(f['到货日期']),
        status: getFieldText(f['订单状态']) || '进行中',
        desc: getFieldText(f['备注']) || '',
      };
    });
    // 获取每个订单的采购项目
    const itemsData = await feishuRequest('GET', '/tables/' + TABLE_ITEM + '/records?page_size=500');
    const itemsMap = {};
    (itemsData.data?.items || []).forEach(r => {
      const f = r.fields;
      const orderRef = f['所属订单'];
      let orderId = '';
      if (Array.isArray(orderRef) && orderRef.length > 0) {
        orderId = orderRef[0].record_id || orderRef[0].text || '';
      } else if (typeof orderRef === 'string') {
        orderId = orderRef;
      }
      if (!itemsMap[orderId]) itemsMap[orderId] = [];
      itemsMap[orderId].push({
        recordId: r.record_id,
        id: getFieldText(f['采购编号']) || r.record_id,
        item: getFieldText(f['采购物品']) || '',
        applicant: getFieldText(f['采购人']) || '',
        manager: '',
        qty: f['数量'] !== undefined ? String(f['数量']) : '',
        supplier: getFieldText(f['供应商']) || '',
        applyDate: formatDate(f['下单日期']),
        arrivalDate: formatDate(f['期望到货日期']),
        status: getFieldText(f['当前进度']) || '待采购',
        note: getFieldText(f['备注']) || '',
      });
    });
    orders.forEach(o => { o.items = itemsMap[o.recordId] || []; });
    res.json({ ok: true, orders });
  } catch (e) {
    console.error('GET /api/orders error:', e.message);
    res.status(500).json({ ok: false, error: e.message });
  }
});

// POST /api/orders
app.post('/api/orders', async (req, res) => {
  try {
    const { name, dept, owner, date, deadline, status, desc } = req.body;
    const fields = {};
    if (name) fields['订单名称'] = name;
    if (dept) fields['申请部门'] = dept;
    if (owner) fields['订单负责人'] = owner;
    if (date) fields['下单日期'] = Math.floor(new Date(date).getTime() / 1000);
    if (deadline) fields['到货日期'] = Math.floor(new Date(deadline).getTime() / 1000);
    if (status) fields['订单状态'] = status;
    if (desc) fields['备注'] = desc;
    const data = await feishuRequest('POST', '/tables/' + TABLE_ORDER + '/records', { fields });
    res.json({ ok: true, recordId: data.data?.record?.record_id });
  } catch (e) {
    console.error('POST /api/orders error:', e.message);
    res.status(500).json({ ok: false, error: e.message });
  }
});

// PUT /api/orders/:recordId
app.put('/api/orders/:recordId', async (req, res) => {
  try {
    const { name, dept, owner, date, deadline, status, desc } = req.body;
    const fields = {};
    if (name !== undefined) fields['订单名称'] = name;
    if (dept !== undefined) fields['申请部门'] = dept;
    if (owner !== undefined) fields['订单负责人'] = owner;
    if (date !== undefined && date) fields['下单日期'] = Math.floor(new Date(date).getTime() / 1000);
    if (deadline !== undefined && deadline) fields['到货日期'] = Math.floor(new Date(deadline).getTime() / 1000);
    if (status !== undefined) fields['订单状态'] = status;
    if (desc !== undefined) fields['备注'] = desc;
    await feishuRequest('PUT', '/tables/' + TABLE_ORDER + '/records/' + req.params.recordId, { fields });
    res.json({ ok: true });
  } catch (e) {
    console.error('PUT /api/orders error:', e.message);
    res.status(500).json({ ok: false, error: e.message });
  }
});

// DELETE /api/orders/:recordId
app.delete('/api/orders/:recordId', async (req, res) => {
  try {
    // 先删除该订单下所有采购项目
    const itemsData = await feishuRequest('GET', '/tables/' + TABLE_ITEM + '/records?page_size=500');
    const toDelete = (itemsData.data?.items || []).filter(r => {
      const orderRef = r.fields['所属订单'];
      let orderId = '';
      if (Array.isArray(orderRef) && orderRef.length > 0) {
        orderId = orderRef[0].record_id || '';
      }
      return orderId === req.params.recordId;
    });
    for (const item of toDelete) {
      await feishuRequest('DELETE', '/tables/' + TABLE_ITEM + '/records/' + item.record_id);
    }
    await feishuRequest('DELETE', '/tables/' + TABLE_ORDER + '/records/' + req.params.recordId);
    res.json({ ok: true });
  } catch (e) {
    console.error('DELETE /api/orders error:', e.message);
    res.status(500).json({ ok: false, error: e.message });
  }
});

// ===== 采购项目 API =====

// POST /api/orders/:recordId/items
app.post('/api/orders/:recordId/items', async (req, res) => {
  try {
    const { item, applicant, qty, supplier, applyDate, arrivalDate, status, note } = req.body;
    const fields = {};
    fields['所属订单'] = [req.params.recordId];
    if (item) fields['采购物品'] = item;
    if (applicant) fields['采购人'] = applicant;
    if (qty !== undefined) fields['数量'] = Number(qty) || 0;
    if (supplier) fields['供应商'] = supplier;
    if (applyDate) fields['下单日期'] = Math.floor(new Date(applyDate).getTime() / 1000);
    if (arrivalDate) fields['期望到货日期'] = Math.floor(new Date(arrivalDate).getTime() / 1000);
    if (status) fields['当前进度'] = status;
    if (note) fields['备注'] = note;
    const data = await feishuRequest('POST', '/tables/' + TABLE_ITEM + '/records', { fields });
    res.json({ ok: true, recordId: data.data?.record?.record_id });
  } catch (e) {
    console.error('POST /api/items error:', e.message);
    res.status(500).json({ ok: false, error: e.message });
  }
});

// PUT /api/items/:recordId
app.put('/api/items/:recordId', async (req, res) => {
  try {
    const { item, applicant, qty, supplier, applyDate, arrivalDate, status, note } = req.body;
    const fields = {};
    if (item !== undefined) fields['采购物品'] = item;
    if (applicant !== undefined) fields['采购人'] = applicant;
    if (qty !== undefined) fields['数量'] = Number(qty) || 0;
    if (supplier !== undefined) fields['供应商'] = supplier;
    if (applyDate !== undefined && applyDate) fields['下单日期'] = Math.floor(new Date(applyDate).getTime() / 1000);
    if (arrivalDate !== undefined && arrivalDate) fields['期望到货日期'] = Math.floor(new Date(arrivalDate).getTime() / 1000);
    if (status !== undefined) fields['当前进度'] = status;
    if (note !== undefined) fields['备注'] = note;
    await feishuRequest('PUT', '/tables/' + TABLE_ITEM + '/records/' + req.params.recordId, { fields });
    res.json({ ok: true });
  } catch (e) {
    console.error('PUT /api/items error:', e.message);
    res.status(500).json({ ok: false, error: e.message });
  }
});

// DELETE /api/items/:recordId
app.delete('/api/items/:recordId', async (req, res) => {
  try {
    await feishuRequest('DELETE', '/tables/' + TABLE_ITEM + '/records/' + req.params.recordId);
    res.json({ ok: true });
  } catch (e) {
    console.error('DELETE /api/items error:', e.message);
    res.status(500).json({ ok: false, error: e.message });
  }
});

// ===== 静态文件服务 =====
app.use(express.static(__dirname));
app.get('*', (req, res) => {
  const indexPath = path.join(__dirname, 'index-api.html');
  if (fs.existsSync(indexPath)) {
    return res.sendFile(indexPath);
  }
  res.sendFile(path.join(__dirname, 'index.html'));
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log('Procurement Kanban server running on port ' + PORT);
});
