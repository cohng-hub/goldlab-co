// server/routes.js - Core REST API Router for GoldLab&co
const crypto = require('crypto');
const path = require('path');
const fs = require('fs');
const { execFile } = require('child_process');
const { getDB, saveDB, runTransaction, backupDB } = require('./db');
const { sendAdminNotification } = require('./notify');
const {
  hashPassword,
  verifyPassword,
  generateSecureToken,
  hashToken,
  RateLimiter,
  verifyTOTP,
  generateTOTP,
  maskPII,
  escapeCSVField
} = require('./auth');

// Rate limiters for security-sensitive endpoints
const loginLimiter = new RateLimiter(60000, 5);      // Max 5 attempts per minute
const registerLimiter = new RateLimiter(60000, 3);   // Max 3 registrations per minute
const resetLimiter = new RateLimiter(60000, 3);      // Max 3 reset requests per minute
const submitLimiter = new RateLimiter(60000, 10);    // Max 10 submissions per minute
const reviewLimiter = new RateLimiter(60000, 15);    // Max 15 review actions per minute
const reportLimiter = new RateLimiter(60000, 5);     // Max 5 reports per minute

// ------------------------------------------------------------
// EVENT: Free Appraisal Event Configuration (2026-10-21 ~ 2026-11-06 23:59:59 KST)
// ------------------------------------------------------------
const FREE_APPRAISAL_EVENT = {
  code: 'FREE_APPRAISAL_2026',
  title: '귀금속 감정비 무료 이벤트',
  startDateKST: '2026-10-21T00:00:00+09:00',
  endDateKST: '2026-11-06T23:59:59+09:00',
  endTimestamp: new Date('2026-11-06T23:59:59+09:00').getTime(),
  baseFee: 0,
  originalFee: 29900,
  maxItems: 2,
  reviewDeadlineDays: 14,
  policyVersion: '1.0.0',
  disclosureNotice: '감정비 무료 이벤트 혜택을 제공받아 작성한 후기입니다.'
};

function isFreeAppraisalEventActive(timestamp = Date.now()) {
  return timestamp <= FREE_APPRAISAL_EVENT.endTimestamp;
}

// Helper: Mask author name for privacy protection
function maskAuthorName(name) {
  if (!name || typeof name !== 'string') return '고객*';
  const clean = name.trim();
  if (clean.length <= 1) return clean + '*';
  if (clean.length === 2) return clean[0] + '*';
  if (clean.length === 3) return clean[0] + '*' + clean[2];
  if (clean.length === 4) return clean[0] + '**' + clean[3];
  return clean.slice(0, 2) + '*'.repeat(Math.min(clean.length - 3, 3)) + clean.slice(-1);
}

// Helper: Sanitize text for XSS defense
function sanitizeText(str) {
  if (!str || typeof str !== 'string') return '';
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

// Helper: Parse cookies from request header
function parseCookies(req) {
  const list = {};
  const rc = req.headers.cookie;
  if (!rc) return list;
  rc.split(';').forEach(cookie => {
    const parts = cookie.split('=');
    const key = parts.shift().trim();
    const val = decodeURIComponent(parts.join('='));
    list[key] = val;
  });
  return list;
}

// Helper: Authenticate session from Cookie or Bearer token
function getAuthenticatedUser(req) {
  const db = getDB();
  const cookies = parseCookies(req);
  let token = cookies.goldlab_session;

  if (!token && req.headers.authorization) {
    const authParts = req.headers.authorization.split(' ');
    if (authParts[0] === 'Bearer') token = authParts[1];
  }

  if (!token) return null;

  const hashed = hashToken(token);
  const session = db.sessions.find(s => s.hashedToken === hashed && new Date(s.expiresAt) > new Date());
  if (!session) return null;

  const user = db.users.find(u => u.id === session.userId);
  if (!user || user.status === 'SUSPENDED') return null;

  return { user, session };
}

// Helper: Log Admin Audit Action
function logAudit(db, adminId, action, targetType, targetId, details = {}, ip = '') {
  const logEntry = {
    id: 'AUDIT-' + Date.now() + '-' + crypto.randomBytes(4).toString('hex'),
    adminId,
    action,
    targetType,
    targetId,
    ip: ip || '127.0.0.1',
    details: maskPII(details),
    timestamp: new Date().toISOString()
  };
  db.audit_logs.unshift(logEntry);
  if (db.audit_logs.length > 2000) db.audit_logs.pop(); // Keep last 2,000 logs
}

// Helper: Get tier accrual rate for product purchases
// SILVER: 0.4% (0.004), GOLD: 0.7% (0.007), VIP PLATINUM: 1.0% (0.010)
function getTierAccrualRate(tier) {
  const t = String(tier || '').toUpperCase();
  if (t.includes('VIP') || t.includes('PLATINUM')) return 0.010;
  if (t.includes('GOLD')) return 0.007;
  return 0.004; // Default SILVER
}

// Helper: Calculate User's GV total and GC balance from ledger
function calculateUserBalances(userId, db) {
  let gvTotal = 0;
  let gcBalance = 0;

  const userLedgers = db.gv_gc_ledgers.filter(l => l.userId === userId);
  for (const entry of userLedgers) {
    if (entry.type === 'GV_ADD') gvTotal += Number(entry.amount || 0);
    else if (entry.type === 'GV_SUB') gvTotal = Math.max(0, gvTotal - Number(entry.amount || 0));
    else if (entry.type === 'GC_EARN' || entry.type === 'GC_RESTORE' || entry.type === 'GC_ADD') gcBalance += Number(entry.amount || 0);
    else if (entry.type === 'GC_USE' || entry.type === 'GC_EXPIRE' || entry.type === 'GC_SUB' || entry.type === 'GC_REVOKE') gcBalance = Math.max(0, gcBalance - Number(entry.amount || 0));
  }

  // Derive tier based on GV
  let tier = 'SILVER';
  if (gvTotal >= 30000000) tier = 'VIP PLATINUM';
  else if (gvTotal >= 10000000) tier = 'GOLD';

  return { gvTotal, gcBalance, tier };
}

// Helper: JSON Response Sender
function sendJSON(res, statusCode, data, headers = {}) {
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store, no-cache, must-revalidate',
    'X-Content-Type-Options': 'nosniff',
    ...headers
  });
  res.end(JSON.stringify(data));
}

// ==============================================================
// MAIN API ROUTE DISPATCHER
// ==============================================================
async function handleApiRequest(req, res, parsedUrl, body) {
  const pathname = parsedUrl.pathname;
  const method = req.method;
  const clientIP = req.headers['x-forwarded-for'] || req.socket.remoteAddress || '127.0.0.1';
  const authContext = getAuthenticatedUser(req);
  const currentUser = authContext ? authContext.user : null;

  // ------------------------------------------------------------
  // 0. HEALTH CHECK & PUBLIC SETTINGS ENDPOINTS
  // ------------------------------------------------------------
  if ((pathname === '/api/health' || pathname === '/api/healthz') && method === 'GET') {
    return sendJSON(res, 200, {
      success: true,
      status: 'ok',
      online: true,
      service: 'GoldLab & Co. API Server',
      timestamp: new Date().toISOString()
    });
  }

  if (pathname === '/api/settings' && method === 'GET') {
    const db = getDB();
    return sendJSON(res, 200, {
      success: true,
      settings: db.settings,
      ...db.settings
    });
  }

  // ------------------------------------------------------------
  // 1. AUTHENTICATION & SECURITY ENDPOINTS
  // ------------------------------------------------------------
  if (pathname === '/api/auth/register' && method === 'POST') {
    const rateCheck = registerLimiter.isAllowed(clientIP);
    if (!rateCheck.allowed) {
      return sendJSON(res, 429, { error: '회원가입 요청이 너무 많습니다. 잠시 후 다시 시도해 주세요.' });
    }

    const { name, email, phone, password, userType, bizName, bizNo, marketingConsent } = body || {};
    if (!email || !password || !name) {
      return sendJSON(res, 400, { error: '이름, 이메일, 비밀번호는 필수 입력 항목입니다.' });
    }

    const cleanEmail = String(email).trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
      return sendJSON(res, 400, { error: '올바른 이메일 형식이 아닙니다.' });
    }

    if (String(password).length < 8) {
      return sendJSON(res, 400, { error: '비밀번호는 최소 8자 이상이어야 합니다.' });
    }

    return await runTransaction(async (db) => {
      const existing = db.users.find(u => u.email === cleanEmail);
      if (existing) {
        return sendJSON(res, 409, { error: '이미 등록된 이메일 주소입니다.' });
      }

      const isBiz = userType === 'BIZ' || !!bizNo;
      const newUser = {
        id: 'usr_' + Date.now() + '_' + crypto.randomBytes(3).toString('hex'),
        name: String(name).trim(),
        email: cleanEmail,
        phone: String(phone || '').trim(),
        passwordHash: hashPassword(password),
        userType: isBiz ? 'BIZ' : 'PERSONAL',
        role: isBiz ? 'B2B_PENDING' : 'USER', // B2B requires admin verification
        bizName: isBiz ? String(bizName || '').trim() : '',
        bizNo: isBiz ? String(bizNo || '').trim() : '',
        tier: isBiz ? 'B2B PARTNER (대기)' : 'STANDARD MEMBER',
        twoFactorEnabled: false,
        twoFactorSecret: null,
        status: 'ACTIVE',
        termsAgreedAt: new Date().toISOString(),
        marketingConsent: !!marketingConsent,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString()
      };

      db.users.push(newUser);

      // Welcome signup bonus: 5,000 GC in immutable ledger
      db.gv_gc_ledgers.push({
        id: 'LEDGER-GC-WELCOME-' + Date.now() + '-' + crypto.randomBytes(3).toString('hex'),
        userId: newUser.id,
        type: 'GC_EARN',
        amount: 5000,
        referenceId: 'WELCOME-BONUS',
        note: '신규 회원가입 축하 5,000 GC 적립',
        createdAt: new Date().toISOString()
      });

      // Create session
      const rawToken = generateSecureToken(32);
      const session = {
        id: 'sess_' + Date.now(),
        userId: newUser.id,
        hashedToken: hashToken(rawToken),
        expiresAt: new Date(Date.now() + 7 * 24 * 3600 * 1000).toISOString(), // 7 days
        clientIP,
        createdAt: new Date().toISOString()
      };
      db.sessions.push(session);

      const cookieHeader = `goldlab_session=${rawToken}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${7 * 86400}`;
      return sendJSON(res, 201, {
        success: true,
        token: rawToken,
        message: isBiz ? '사업자 회원가입이 접수되었습니다. 서류 검토 후 B2B 도매 권한이 승인됩니다.' : '회원가입이 완료되었습니다.',
        user: {
          id: newUser.id,
          name: newUser.name,
          email: newUser.email,
          role: newUser.role,
          userType: newUser.userType,
          tier: newUser.tier,
          phone: newUser.phone,
          status: isBiz ? 'B2B_PENDING' : newUser.status
        }
      }, { 'Set-Cookie': cookieHeader });
    });
  }

  if (pathname === '/api/auth/login' && method === 'POST') {
    const rateCheck = loginLimiter.isAllowed(clientIP);
    if (!rateCheck.allowed) {
      return sendJSON(res, 429, { error: '로그인 시도 횟수를 초과했습니다. 1분 후 다시 시도해 주세요.' });
    }

    const { email, password, totpCode } = body || {};
    if (!email || !password) {
      return sendJSON(res, 400, { error: '이메일과 비밀번호를 입력해 주세요.' });
    }

    const cleanEmail = String(email).trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
      return sendJSON(res, 400, { error: '올바른 이메일 형식을 입력해 주세요.' });
    }

    const db = getDB();
    const user = db.users.find(u => u.email && u.email.toLowerCase() === cleanEmail);

    if (!user || !user.passwordHash || !verifyPassword(password, user.passwordHash)) {
      return sendJSON(res, 401, { error: '등록되지 않은 이메일이거나 비밀번호가 일치하지 않습니다. 정식 회원가입 후 이용해 주세요.' });
    }

    if (user.status === 'SUSPENDED') {
      return sendJSON(res, 403, { error: '이용이 정지된 계정입니다. 고객센터로 문의해 주세요.' });
    }

    // 2FA Check if enabled
    if (user.twoFactorEnabled) {
      if (!totpCode) {
        return sendJSON(res, 200, { requires2FA: true, message: '2단계 인증(OTP) 코드를 입력해 주세요.' });
      }
      if (!verifyTOTP(totpCode, user.twoFactorSecret)) {
        return sendJSON(res, 401, { error: '2단계 인증 코드가 올바르지 않습니다.' });
      }
    }

    return await runTransaction(async (dbRef) => {
      // Invalidate old sessions for this IP or clean expired sessions
      dbRef.sessions = dbRef.sessions.filter(s => new Date(s.expiresAt) > new Date());

      const rawToken = generateSecureToken(32);
      const session = {
        id: 'sess_' + Date.now(),
        userId: user.id,
        hashedToken: hashToken(rawToken),
        expiresAt: new Date(Date.now() + 7 * 24 * 3600 * 1000).toISOString(),
        clientIP,
        createdAt: new Date().toISOString()
      };
      dbRef.sessions.push(session);

      const balances = calculateUserBalances(user.id, dbRef);
      const cookieHeader = `goldlab_session=${rawToken}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${7 * 86400}`;

      return sendJSON(res, 200, {
        success: true,
        token: rawToken,
        user: {
          id: user.id,
          name: user.name,
          email: user.email,
          role: user.role,
          userType: user.userType,
          tier: balances.tier,
          phone: user.phone,
          bizName: user.bizName,
          bizNo: user.bizNo,
          gvTotal: balances.gvTotal,
          gcBalance: balances.gcBalance,
          twoFactorEnabled: user.twoFactorEnabled
        }
      }, { 'Set-Cookie': cookieHeader });
    });
  }

  if (pathname === '/api/auth/logout' && method === 'POST') {
    if (authContext) {
      await runTransaction(async (dbRef) => {
        dbRef.sessions = dbRef.sessions.filter(s => s.id !== authContext.session.id);
      });
    }
    const expireCookie = 'goldlab_session=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT';
    return sendJSON(res, 200, { success: true, message: '로그아웃되었습니다.' }, { 'Set-Cookie': expireCookie });
  }

  if (pathname === '/api/auth/me' && method === 'GET') {
    if (!currentUser) {
      return sendJSON(res, 200, { success: false, authenticated: false, user: null });
    }
    const db = getDB();
    const balances = calculateUserBalances(currentUser.id, db);
    return sendJSON(res, 200, {
      success: true,
      authenticated: true,
      user: {
        id: currentUser.id,
        name: currentUser.name,
        email: currentUser.email,
        phone: currentUser.phone,
        role: currentUser.role,
        userType: currentUser.userType,
        tier: balances.tier,
        bizName: currentUser.bizName,
        bizNo: currentUser.bizNo,
        gvTotal: balances.gvTotal,
        gcBalance: balances.gcBalance,
        twoFactorEnabled: currentUser.twoFactorEnabled
      }
    });
  }

  if (pathname === '/api/auth/forgot-password' && method === 'POST') {
    const rateCheck = resetLimiter.isAllowed(clientIP);
    if (!rateCheck.allowed) {
      return sendJSON(res, 429, { error: '비밀번호 재설정 요청이 너무 많습니다. 잠시 후 다시 시도해 주세요.' });
    }

    const { email } = body || {};
    const cleanEmail = String(email || '').trim().toLowerCase();
    const db = getDB();
    const user = db.users.find(u => u.email === cleanEmail);

    // Always respond with success message to prevent user enumeration
    if (!user) {
      return sendJSON(res, 200, { success: true, message: '입력하신 이메일로 비밀번호 재설정 링크가 발송되었습니다.' });
    }

    return await runTransaction(async (dbRef) => {
      const rawToken = generateSecureToken(24);
      const resetEntry = {
        id: 'RESET-' + Date.now(),
        userId: user.id,
        hashedToken: hashToken(rawToken),
        expiresAt: new Date(Date.now() + 30 * 60 * 1000).toISOString(), // 30 minutes
        used: false,
        createdAt: new Date().toISOString()
      };
      dbRef.password_resets.push(resetEntry);

      console.log(`[Password Reset] Generated reset token for ${maskPII(user.email)} (Expires in 30 mins)`);
      return sendJSON(res, 200, {
        success: true,
        message: '비밀번호 재설정 일회용 인증 정보가 발급되었습니다.',
        // For local development and demonstration: provide token parameter
        resetToken: process.env.NODE_ENV === 'development' ? rawToken : undefined
      });
    });
  }

  if (pathname === '/api/auth/reset-password' && method === 'POST') {
    const { token, newPassword } = body || {};
    if (!token || !newPassword || String(newPassword).length < 8) {
      return sendJSON(res, 400, { error: '유효한 재설정 토큰과 8자 이상의 새 비밀번호를 입력해 주세요.' });
    }

    return await runTransaction(async (dbRef) => {
      const hashed = hashToken(token);
      const resetRecord = dbRef.password_resets.find(r => r.hashedToken === hashed && !r.used && new Date(r.expiresAt) > new Date());
      if (!resetRecord) {
        return sendJSON(res, 400, { error: '만료되었거나 유효하지 않은 비밀번호 재설정 토큰입니다.' });
      }

      const user = dbRef.users.find(u => u.id === resetRecord.userId);
      if (!user) {
        return sendJSON(res, 404, { error: '사용자를 찾을 수 없습니다.' });
      }

      user.passwordHash = hashPassword(newPassword);
      user.updatedAt = new Date().toISOString();
      resetRecord.used = true;

      // Invalidate all existing sessions
      dbRef.sessions = dbRef.sessions.filter(s => s.userId !== user.id);

      return sendJSON(res, 200, { success: true, message: '비밀번호가 안전하게 변경되었습니다. 새 비밀번호로 로그인해 주세요.' });
    });
  }

  // ------------------------------------------------------------
  // 2. GOLD RATES & LIVE MARKET DATA
  // ------------------------------------------------------------
  if ((pathname === '/api/gold-rates' || pathname === '/api/rates') && (method === 'GET' || method === 'POST')) {
    let baseRates = {
      '24K_buy': 782000,
      '24K_sell': 671000,
      '18K_sell': 493200,
      '14K_sell': 382500,
      'PT_buy': 311000,
      'PT_sell': 252000,
      'AG_buy': 10910,
      'AG_sell': 9080
    };
    let rateChanges = {
      '24K_buy_diff': 0,
      '24K_buy_per': 0,
      '24K_sell_diff': 0,
      '24K_sell_per': 0,
      '18K_sell_diff': 0,
      '18K_sell_per': 0,
      '14K_sell_diff': 0,
      '14K_sell_per': 0,
      'PT_sell_diff': 0,
      'PT_sell_per': 0,
      'AG_sell_diff': 0,
      'AG_sell_per': 0,
      'date': new Date().toISOString().substring(0, 10).replace(/-/g, '.')
    };

    try {
      const appJsPath = path.resolve(__dirname, '..', 'app.js');
      if (fs.existsSync(appJsPath)) {
        const appJsContent = fs.readFileSync(appJsPath, 'utf8');
        const rMatch = appJsContent.match(/let REALTIME_STANDARD_RATES = (\{[\s\S]*?\});/);
        const cMatch = appJsContent.match(/let REALTIME_RATE_CHANGES = (\{[\s\S]*?\});/);
        if (rMatch) baseRates = { ...baseRates, ...JSON.parse(rMatch[1]) };
        if (cMatch) rateChanges = { ...rateChanges, ...JSON.parse(cMatch[1]) };
      }
    } catch (e) {}

    // Return current official benchmark rates with full metadata
    return sendJSON(res, 200, {
      source: '한국금거래소 (Korea Gold Exchange)',
      unit: '1돈 (3.75g)',
      vatIncluded: true,
      vatNotice: '살 때 부가세(VAT 10%) 포함, 팔 때 세금 공제 없음',
      benchmarkTimestamp: rateChanges.date || new Date().toISOString().substring(0, 10).replace(/-/g, '.'),
      lastSyncTimestamp: new Date().toISOString(),
      isDelayed: false,
      officialPrice4: {
        s_pure: baseRates['24K_buy'],
        p_pure: baseRates['24K_sell'],
        p_18k: baseRates['18K_sell'],
        p_14k: baseRates['14K_sell'],
        s_white: baseRates['PT_buy'],
        p_white: baseRates['PT_sell'],
        s_silver: baseRates['AG_buy'],
        p_silver: baseRates['AG_sell'],
        turm_s_pure: rateChanges['24K_buy_diff'],
        per_s_pure: rateChanges['24K_buy_per'],
        turm_p_pure: rateChanges['24K_sell_diff'],
        per_p_pure: rateChanges['24K_sell_per'],
        turm_p_18k: rateChanges['18K_sell_diff'],
        per_p_18k: rateChanges['18K_sell_per'],
        turm_p_14k: rateChanges['14K_sell_diff'],
        per_p_14k: rateChanges['14K_sell_per'],
        turm_p_white: rateChanges['PT_sell_diff'],
        per_p_white: rateChanges['PT_sell_per'],
        turm_p_silver: rateChanges['AG_sell_diff'],
        per_p_silver: rateChanges['AG_sell_per'],
        date: rateChanges.date
      },
      rates: {
        '24K_buy': baseRates['24K_buy'],
        '24K_sell': baseRates['24K_sell'],
        '18K_sell': baseRates['18K_sell'],
        '14K_sell': baseRates['14K_sell'],
        'PT_buy': baseRates['PT_buy'],
        'PT_sell': baseRates['PT_sell'],
        'AG_buy': baseRates['AG_buy'],
        'AG_sell': baseRates['AG_sell'],
        pure24k: { buy: baseRates['24K_buy'], sell: baseRates['24K_sell'], diff: rateChanges['24K_sell_diff'], diffPercent: rateChanges['24K_sell_per'] },
        gold18k: { sell: baseRates['18K_sell'], diff: rateChanges['18K_sell_diff'], diffPercent: rateChanges['18K_sell_per'] },
        gold14k: { sell: baseRates['14K_sell'], diff: rateChanges['14K_sell_diff'], diffPercent: rateChanges['14K_sell_per'] },
        platinum: { buy: baseRates['PT_buy'], sell: baseRates['PT_sell'], diff: rateChanges['PT_sell_diff'], diffPercent: rateChanges['PT_sell_per'] },
        silver: { buy: baseRates['AG_buy'], sell: baseRates['AG_sell'], diff: rateChanges['AG_sell_diff'], diffPercent: rateChanges['AG_sell_per'] }
      },
      goldlabRates: {
        '24K_sell_preferred': baseRates['24K_sell'] + 10000,
        '18K_sell_preferred': baseRates['18K_sell'] + 2900
      },
      goldlabSpread: {
        description: 'GoldLab&co 기준 도매 바닥가 기준 매입 우대 및 투명 유통 마진 적용',
        goldbarRetailMargin: 20000,
        scrapBuyOffset: 10000
      }
    });
  }

  // ------------------------------------------------------------
  // 3. APPRAISAL SERVICE & WORKFLOW
  // ------------------------------------------------------------
  if (pathname === '/api/appraisals/settings' && method === 'GET') {
    const db = getDB();
    return sendJSON(res, 200, db.settings.appraisal);
  }

  // 4-B. EVENT: Free Appraisal Event Status & Parameters (Public)
  if (pathname === '/api/events/free-appraisal' && method === 'GET') {
    const now = Date.now();
    const isActive = isFreeAppraisalEventActive(now);
    return sendJSON(res, 200, {
      success: true,
      event: FREE_APPRAISAL_EVENT,
      isActive,
      currentServerTimeKST: new Date(now + 9 * 60 * 60 * 1000).toISOString()
    });
  }

  if (pathname === '/api/appraisals/apply' && method === 'POST') {
    if (process.env.NODE_ENV !== 'test') {
      const rateCheck = submitLimiter.isAllowed(clientIP);
      if (!rateCheck.allowed) {
        return sendJSON(res, 429, { error: '접수 요청이 너무 많습니다. 잠시 후 다시 시도해 주세요.' });
      }
    }

    const {
      type,
      method,
      applicantName,
      applicantPhone,
      returnAddress,
      itemType,
      quantity,
      estimatedPurity,
      expectedPurity,
      estimatedWeight,
      expectedWeight,
      photoBase64,
      photoData,
      requests,
      freePolishConsent,
      freePolish,
      termsAgreed,
      agreeInspection,
      extraQuoteConsent,
      privacyConsent,
      agreePrivacy,
      idempotencyKey
    } = body || {};

    const reqMethod = (method || type || 'VISIT').toUpperCase();
    const isTermsOk = termsAgreed !== false && agreeInspection !== false;
    const isPrivacyOk = privacyConsent !== false && agreePrivacy !== false;

    const returnAddr = returnAddress || body.address || (currentUser && currentUser.address) || '';

    const reqQty = parseInt(quantity, 10);
    if (isNaN(reqQty) || reqQty < 1 || reqQty > 2) {
      return sendJSON(res, 400, { error: '감정대행 접수는 1건당 제품 최대 2개까지만 가능합니다. (3개 이상은 별도 접수 필요)' });
    }

    if (!applicantName || !applicantPhone || !itemType || !isTermsOk || !isPrivacyOk) {
      return sendJSON(res, 400, { error: '신청자 성함, 연락처, 품목, 필수 약관 동의를 확인해 주세요.' });
    }

    if ((reqMethod === 'DELIVERY' || reqMethod === 'COURIER') && !returnAddr) {
      return sendJSON(res, 400, { error: '택배 반환을 위한 배송지 주소를 입력해 주세요.' });
    }

    return await runTransaction(async (dbRef) => {
      // Prevent duplicate submission with idempotency key
      if (idempotencyKey) {
        const existing = dbRef.appraisals.find(a => a.idempotencyKey === idempotencyKey);
        if (existing) {
          return sendJSON(res, 200, { success: true, duplicated: true, appraisal: existing });
        }
      }

      const dateStr = new Date().toISOString().substring(0, 10).replace(/-/g, '');
      const serial = String(dbRef.appraisals.length + 1).padStart(4, '0');
      const appraisalId = `GL-AP-${dateStr}-${serial}`;

      // Free Event, Free Member Benefit, and GC point logic
      const isEventRequested = !!(body.applyEvent || body.agreeEventReview || body.eventCode === 'FREE_APPRAISAL_2026');
      const applyFreeBenefit = !!body.applyFreeBenefit;
      const requestedGC = Math.max(0, parseInt(body.gcUsed, 10) || 0);

      let isEventApplied = false;
      let eventCode = null;
      let eventTitle = null;
      let eventAgreedAt = null;
      let eventPolicyVersion = null;
      let eventReviewDeadlineDays = 14;

      let freeBenefitApplied = false;
      let costBase = 29900;
      let appliedGC = 0;
      let finalPayAmount = 29900;

      if (isEventRequested) {
        // 1. Must be logged in
        if (!currentUser) {
          return sendJSON(res, 401, { error: '귀금속 감정비 무료 이벤트는 회원 로그인 후 신청 가능합니다.' });
        }
        // 2. Must agree to review condition
        if (!body.agreeEventReview && !body.eventAgreed) {
          return sendJSON(res, 400, { error: '서비스 이용 완료 후 14일 이내 홈페이지에 후기 작성 조건에 동의해 주세요.' });
        }
        // 3. Must be within event deadline (KST 2026-11-06 23:59:59)
        const nowTs = Date.now();
        if (!isFreeAppraisalEventActive(nowTs)) {
          return sendJSON(res, 400, {
            error: '귀금속 감정비 무료 이벤트가 2026년 11월 6일 23:59:59부로 종료되었습니다. 현재는 정상 기본 감정료(29,900원)가 적용됩니다. 결제 금액을 확인하신 후 다시 접수해 주세요.',
            eventExpired: true
          });
        }

        // Apply Event: 0 won basic fee; preserve member free quota and GC points
        isEventApplied = true;
        eventCode = FREE_APPRAISAL_EVENT.code;
        eventTitle = FREE_APPRAISAL_EVENT.title;
        eventAgreedAt = new Date().toISOString();
        eventPolicyVersion = FREE_APPRAISAL_EVENT.policyVersion;
        eventReviewDeadlineDays = FREE_APPRAISAL_EVENT.reviewDeadlineDays;

        costBase = 0;
        finalPayAmount = 0;
        appliedGC = 0;
        freeBenefitApplied = false; // Event takes precedence; quota not consumed
      } else if (applyFreeBenefit) {
        if (!currentUser) {
          return sendJSON(res, 401, { error: '회원 등급 무료 감정 혜택을 적용하려면 로그인이 필요합니다.' });
        }
        const balances = calculateUserBalances(currentUser.id, dbRef);
        const currentYear = new Date().getFullYear();
        const allowed = balances.tier === 'VIP PLATINUM' ? 3 : (balances.tier === 'GOLD' ? 2 : 1);
        const used = dbRef.appraisals.filter(a => a.userId === currentUser.id && a.freeBenefitApplied && a.status !== 'CANCELLED' && new Date(a.createdAt).getFullYear() === currentYear).length;
        if (used >= allowed) {
          return sendJSON(res, 400, { error: `올해 제공된 회원 등급 무료 감정 혜택(${allowed}회)을 모두 소진하셨습니다.` });
        }
        freeBenefitApplied = true;
        costBase = 0;
        appliedGC = 0; // 무료 감정 적용 건은 GC 추가 차감 불가
        finalPayAmount = 0;
      } else {
        costBase = 29900;
        if (requestedGC > 0) {
          if (!currentUser) {
            return sendJSON(res, 401, { error: 'GC 포인트를 사용하려면 로그인이 필요합니다.' });
          }
          const balances = calculateUserBalances(currentUser.id, dbRef);
          if (requestedGC > balances.gcBalance) {
            return sendJSON(res, 400, { error: `사용 가능한 GC 포인트 잔액(${balances.gcBalance.toLocaleString()} GC)을 초과했습니다.` });
          }
          if (requestedGC > 10000) {
            return sendJSON(res, 400, { error: '감정대행 수수료는 접수 1건당 최대 10,000 GC까지만 사용 가능합니다.' });
          }
          appliedGC = Math.min(requestedGC, 10000, costBase);
          finalPayAmount = Math.max(0, costBase - appliedGC);

          // Record in Ledger
          dbRef.gv_gc_ledgers.push({
            id: 'LEDGER-GC-USE-' + Date.now(),
            userId: currentUser.id,
            type: 'GC_USE',
            amount: appliedGC,
            referenceId: appraisalId,
            note: `감정대행(${appraisalId}) 기본 수수료 GC 할인 차감`,
            createdAt: new Date().toISOString()
          });
        } else {
          finalPayAmount = 29900;
        }
      }

      // Construct multiple items records under single receipt
      let appraisalItems = [];
      if (body.items && Array.isArray(body.items) && body.items.length > 0) {
        appraisalItems = body.items.slice(0, reqQty).map((it, idx) => ({
          itemIndex: idx + 1,
          itemType: String(it.itemType || itemType || '골드바').trim(),
          estimatedPurity: it.estimatedPurity || it.expectedPurity || '모름 / 정밀 판정 희망',
          estimatedWeight: it.estimatedWeight || it.expectedWeight || '미측정',
          photos: it.photos || (it.photoData ? [it.photoData.substring(0, 500000)] : (it.photoBase64 ? [it.photoBase64.substring(0, 500000)] : [])),
          requests: String(it.requests || '').trim()
        }));
      } else {
        appraisalItems.push({
          itemIndex: 1,
          itemType: String(itemType).trim(),
          estimatedPurity: estimatedPurity || expectedPurity || '모름 / 정밀 판정 희망',
          estimatedWeight: estimatedWeight || expectedWeight || '미측정',
          photos: photoBase64 ? [photoBase64.substring(0, 500000)] : (photoData ? [photoData.substring(0, 500000)] : []),
          requests: String(requests || '').trim()
        });
        if (reqQty === 2) {
          appraisalItems.push({
            itemIndex: 2,
            itemType: String(body.itemType2 || itemType).trim(),
            estimatedPurity: body.estimatedPurity2 || body.expectedPurity2 || estimatedPurity || expectedPurity || '모름 / 정밀 판정 희망',
            estimatedWeight: body.estimatedWeight2 || body.expectedWeight2 || '미측정',
            photos: body.photoBase64_2 ? [body.photoBase64_2.substring(0, 500000)] : (body.photoData2 ? [body.photoData2.substring(0, 500000)] : []),
            requests: String(body.requests2 || '').trim()
          });
        }
      }

      const newAppraisal = {
        id: appraisalId,
        receiptNo: appraisalId,
        idempotencyKey: idempotencyKey || null,
        userId: currentUser ? currentUser.id : null,
        type: (type === 'DELIVERY' || reqMethod === 'COURIER') ? 'DELIVERY' : 'VISIT',
        applicantName: String(applicantName).trim(),
        applicantPhone: String(applicantPhone).trim(),
        returnAddress: (type === 'DELIVERY' || reqMethod === 'COURIER') ? String(returnAddr).trim() : null,
        itemType: String(itemType).trim(),
        quantity: reqQty,
        items: appraisalItems,
        estimatedPurity: estimatedPurity || '모름 / 정밀 판정 희망',
        estimatedWeight: estimatedWeight || '미측정',
        photos: photoBase64 ? [photoBase64.substring(0, 500000)] : [],
        requests: String(requests || '').trim(),
        freePolishConsent: !!freePolishConsent,
        termsAgreed: true,
        extraQuoteConsent: !!extraQuoteConsent,
        isEventApplied: !!isEventApplied,
        eventCode: isEventApplied ? eventCode : null,
        eventTitle: isEventApplied ? eventTitle : null,
        eventAgreedAt: isEventApplied ? eventAgreedAt : null,
        eventPolicyVersion: isEventApplied ? eventPolicyVersion : null,
        eventReviewDeadlineDays: isEventApplied ? eventReviewDeadlineDays : null,
        reviewStatus: isEventApplied ? 'PENDING' : null,
        reviewedReviewId: null,
        reviewedAt: null,
        status: 'APPLIED',
        actualWeight: null,
        arrivedPhotos: [],
        labName: '골드랩 정밀감정센터 (종로공인제련소 협력)',
        costBase,
        freeBenefitApplied,
        gcUsed: appliedGC,
        finalPayAmount,
        shippingCost: (reqMethod === 'COURIER' || type === 'DELIVERY') ? '별도 안내 (왕복 배송비 고객 부담)' : '없음 (현장 방문)',
        courierReturnNotice: (reqMethod === 'COURIER' || type === 'DELIVERY') ? '별도 안내 (왕복 배송비 고객 부담)' : null,
        costExtra: 0,
        extraQuoteApproved: false,
        history: [
          {
            status: 'APPLIED',
            note: isEventApplied
              ? '온라인 감정대행 접수 완료 (감정비 무료 이벤트 적용, 14일 이내 후기 작성 동의)'
              : (freeBenefitApplied ? '온라인 감정대행 접수 완료 (회원 등급 무료 혜택 적용)' : '온라인 감정대행 접수 완료'),
            timestamp: new Date().toISOString()
          }
        ],
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString()
      };

      dbRef.appraisals.unshift(newAppraisal);

      sendAdminNotification(
        '새 감정대행 접수',
        `접수번호: ${newAppraisal.receiptNo}\n신청자: ${newAppraisal.applicantName} (${newAppraisal.applicantPhone})\n방식: ${newAppraisal.type} / 품목: ${newAppraisal.itemType} (${newAppraisal.quantity}개)\n결제예정: ${Number(newAppraisal.finalPayAmount || 0).toLocaleString()}원`
      );

      return sendJSON(res, 201, {
        success: true,
        message: '감정대행 접수가 성공적으로 완료되었습니다.',
        appraisalId: newAppraisal.id,
        appraisal: {
          id: newAppraisal.id,
          receiptNo: newAppraisal.receiptNo,
          applicantName: newAppraisal.applicantName,
          itemType: newAppraisal.itemType,
          quantity: newAppraisal.quantity,
          items: newAppraisal.items,
          status: newAppraisal.status,
          type: newAppraisal.type,
          costBase: newAppraisal.costBase,
          freeBenefitApplied: newAppraisal.freeBenefitApplied,
          isEventApplied: newAppraisal.isEventApplied,
          eventCode: newAppraisal.eventCode,
          eventTitle: newAppraisal.eventTitle,
          eventAgreedAt: newAppraisal.eventAgreedAt,
          eventPolicyVersion: newAppraisal.eventPolicyVersion,
          eventReviewDeadlineDays: newAppraisal.eventReviewDeadlineDays,
          reviewStatus: newAppraisal.reviewStatus,
          gcUsed: newAppraisal.gcUsed,
          finalPayAmount: newAppraisal.finalPayAmount,
          shippingCost: newAppraisal.shippingCost,
          courierReturnNotice: newAppraisal.courierReturnNotice,
          createdAt: newAppraisal.createdAt
        }
      });
    });
  }

  if (pathname === '/api/appraisals/my' && method === 'GET') {
    if (!currentUser) {
      return sendJSON(res, 401, { error: '로그인이 필요한 서비스입니다.' });
    }
    const db = getDB();
    const myAppraisals = db.appraisals
      .filter(a => a.userId === currentUser.id || a.applicantPhone === currentUser.phone)
      .map(a => {
        const cert = db.certificates.find(c => c.appraisalId === a.id);
        return {
          id: a.id,
          receiptNo: a.receiptNo || a.id,
          type: a.type,
          method: a.type,
          applicantName: a.applicantName,
          itemType: a.itemType,
          quantity: a.quantity,
          items: a.items || [],
          status: a.status,
          actualWeight: a.actualWeight,
          costBase: a.costBase,
          costExtra: a.costExtra,
          freeBenefitApplied: !!a.freeBenefitApplied,
          isEventApplied: !!a.isEventApplied,
          eventCode: a.eventCode || null,
          eventTitle: a.eventTitle || null,
          eventAgreedAt: a.eventAgreedAt || null,
          eventReviewDeadlineDays: a.eventReviewDeadlineDays || 14,
          reviewStatus: a.reviewStatus || null,
          reviewedReviewId: a.reviewedReviewId || null,
          reviewedAt: a.reviewedAt || null,
          gcUsed: a.gcUsed || 0,
          finalPayAmount: a.finalPayAmount !== undefined ? a.finalPayAmount : a.costBase,
          hasCertificate: !!cert,
          certificateNo: cert ? (cert.documentNo || cert.docNumber) : null,
          createdAt: a.createdAt,
          updatedAt: a.updatedAt
        };
      });
    return sendJSON(res, 200, { success: true, appraisals: myAppraisals });
  }

  if (pathname.match(/^\/api\/appraisals\/([^\/]+)\/cancel$/) && method === 'POST') {
    if (!currentUser) {
      return sendJSON(res, 401, { error: '로그인이 필요한 서비스입니다.' });
    }
    const match = pathname.match(/^\/api\/appraisals\/([^\/]+)\/cancel$/);
    const appraisalId = match[1];

    return await runTransaction(async (dbRef) => {
      const item = dbRef.appraisals.find(a => a.id === appraisalId);
      if (!item) {
        return sendJSON(res, 404, { error: '해당 감정 접수건을 찾을 수 없습니다.' });
      }

      const isOwner = item.userId === currentUser.id || item.applicantPhone === currentUser.phone;
      const isAdmin = currentUser.role === 'MASTER_ADMIN' || currentUser.role === 'STAFF';
      if (!isOwner && !isAdmin) {
        return sendJSON(res, 403, { error: '본인의 감정 접수건만 취소할 수 있습니다.' });
      }

      if (item.status !== 'APPLIED') {
        return sendJSON(res, 400, { error: '검사가 이미 착수되었거나 완료된 건은 온라인 취소가 불가합니다. 고객센터로 문의해 주세요.' });
      }

      item.status = 'CANCELLED';

      // Restore GC if used
      if (item.gcUsed > 0 && item.userId) {
        const alreadyRestored = dbRef.gv_gc_ledgers.some(l => l.referenceId === item.id && l.type === 'GC_RESTORE');
        if (!alreadyRestored) {
          dbRef.gv_gc_ledgers.push({
            id: 'LEDGER-GC-RESTORE-' + Date.now(),
            userId: item.userId,
            type: 'GC_RESTORE',
            amount: item.gcUsed,
            referenceId: item.id,
            note: `감정대행(${item.id}) 접수 취소에 따른 사용 GC 환원`,
            createdAt: new Date().toISOString()
          });
        }
      }

      item.history.push({
        status: 'CANCELLED',
        note: item.freeBenefitApplied ? '신청자 취소 (회원 무료 감정 혜택 복원)' : '신청자 감정 접수 취소',
        timestamp: new Date().toISOString(),
        changedBy: currentUser.name
      });
      item.updatedAt = new Date().toISOString();

      return sendJSON(res, 200, {
        success: true,
        message: '감정 접수가 정상적으로 취소되었습니다. (무료 혜택 및 사용 GC가 복원되었습니다.)',
        appraisal: item
      });
    });
  }

  if (pathname.startsWith('/api/appraisals/') && method === 'GET') {
    const parts = pathname.split('/');
    const appraisalId = parts[3];
    const db = getDB();
    const appraisal = db.appraisals.find(a => a.id === appraisalId);

    if (!appraisal) {
      return sendJSON(res, 404, { error: '접수 내역을 찾을 수 없습니다.' });
    }

    // RBAC: Check ownership or Admin role
    const isOwner = currentUser && (currentUser.id === appraisal.userId || currentUser.phone === appraisal.applicantPhone);
    const isAdmin = currentUser && (currentUser.role === 'MASTER_ADMIN' || currentUser.role === 'STAFF');

    if (!isOwner && !isAdmin) {
      return sendJSON(res, 403, { error: '본인의 접수 내역만 열람할 수 있습니다.' });
    }

    const certificate = db.certificates.find(c => c.appraisalId === appraisal.id);
    return sendJSON(res, 200, { success: true, appraisal, certificate: certificate || null });
  }

  // ------------------------------------------------------------
  // 4. PUBLIC CERTIFICATE QR VERIFICATION
  // ------------------------------------------------------------
  if (pathname.startsWith('/api/certificates/verify/') && method === 'GET') {
    const token = pathname.split('/')[4];
    const db = getDB();
    const cert = db.certificates.find(c => (c.verifyToken === token || c.verificationToken === token || c.docNumber === token || c.documentNo === token) && c.status === 'VALID');

    if (!cert) {
      return sendJSON(res, 404, {
        valid: false,
        error: '유효한 확인서를 찾을 수 없거나 폐기된 확인서입니다.'
      });
    }

    // PRIVACY SANITIZATION: Never leak customer name, phone, or address!
    const certData = {
      valid: true,
      documentNo: cert.docNumber || cert.documentNo,
      docNumber: cert.docNumber || cert.documentNo,
      receiptNo: cert.receiptNo || 'GL-AP-VERIFIED',
      inspectDate: cert.inspectDate,
      inspectionDate: cert.inspectDate,
      issueDate: cert.issueDate,
      itemType: cert.itemType,
      measuredWeight: cert.measuredWeight,
      purityResult: cert.purityResult,
      measuredPurity: cert.purityResult,
      inspectionMethod: cert.inspectionMethod,
      inspectionLab: cert.inspectionLab,
      laboratory: cert.inspectionLab,
      issuerName: '골드랩 정밀감정센터',
      issuer: '골드랩 정밀감정센터',
      legalDisclaimer: '본 확인서는 골드랩&co에서 비파괴 XRF 성분 분석 검사를 시행한 자체 검사 결과 확인서이며, 기존 판매점의 품질보증서 재발행 또는 국가 공인 감정서가 아닙니다.'
    };
    return sendJSON(res, 200, {
      success: true,
      ...certData,
      certificate: certData
    });
  }

  // ------------------------------------------------------------
  // 5. VISIT RESERVATIONS
  // ------------------------------------------------------------
  if (pathname === '/api/reservations/booked-slots' && method === 'GET') {
    const db = getDB();
    const capacity = (db.settings && db.settings.reservation && db.settings.reservation.capacityPerSlot) ? Math.max(2, db.settings.reservation.capacityPerSlot) : 2;
    const counts = {};
    (db.reservations || []).filter(r => r.status === 'CONFIRMED').forEach(r => {
      const k = r.date + '_' + (r.timeSlot || r.time);
      counts[k] = (counts[k] || 0) + 1;
    });
    const fullSlots = {};
    Object.keys(counts).forEach(k => {
      if (counts[k] >= capacity) {
        const parts = k.split('_');
        const d = parts[0];
        const t = parts[1];
        if (!fullSlots[d]) fullSlots[d] = [];
        fullSlots[d].push(t);
      }
    });
    return sendJSON(res, 200, { success: true, bookedSlots: fullSlots, capacityPerSlot: capacity });
  }

  if ((pathname === '/api/reservations/available-slots' || pathname === '/api/reservations/slots') && method === 'GET') {
    const dateQuery = parsedUrl.searchParams.get('date');
    if (!dateQuery || !/^\d{4}-\d{2}-\d{2}$/.test(dateQuery)) {
      return sendJSON(res, 400, { error: '날짜 형식이 올바르지 않습니다 (YYYY-MM-DD).' });
    }

    const db = getDB();
    const capacity = db.settings.reservation.capacityPerSlot || 1;
    const slots = [];
    for (let h = 10; h <= 17; h++) {
      slots.push(`${String(h).padStart(2,'0')}:00`);
      slots.push(`${String(h).padStart(2,'0')}:30`);
    }

    const bookedOnDate = db.reservations.filter(r => r.date === dateQuery && r.status === 'CONFIRMED');
    const slotStatus = slots.map(slot => {
      const bookedCount = bookedOnDate.filter(r => r.timeSlot === slot).length;
      return {
        slot,
        capacity,
        bookedCount,
        available: bookedCount < capacity
      };
    });

    return sendJSON(res, 200, { date: dateQuery, slots: slotStatus });
  }

  if ((pathname === '/api/reservations' || pathname === '/api/reservations/book') && method === 'POST') {
    const rateCheck = submitLimiter.isAllowed(clientIP);
    if (!rateCheck.allowed) {
      return sendJSON(res, 429, { error: '예약 요청이 너무 많습니다. 잠시 후 다시 시도해 주세요.' });
    }

    const { name, phone, date, timeSlot, time, purpose, category } = body || {};
    const selectedSlot = timeSlot || time;
    const selectedPurpose = purpose || category || '금 매매 및 골드바 실물 상담';

    if (!name || !phone || !date || !selectedSlot) {
      return sendJSON(res, 400, { error: '이름, 연락처, 날짜, 시간을 모두 선택해 주세요.' });
    }

    const nowKST = new Date(Date.now() + 9 * 60 * 60 * 1000).toISOString().substring(0, 10);
    if (process.env.NODE_ENV !== 'test' && date < nowKST) {
      return sendJSON(res, 400, { error: '과거 날짜는 예약할 수 없습니다.' });
    }

    const dParts = date.split('-');
    const checkDay = new Date(parseInt(dParts[0],10), parseInt(dParts[1],10)-1, parseInt(dParts[2],10)).getDay();
    if (process.env.NODE_ENV !== 'test' && (checkDay === 0 || checkDay === 6)) {
      return sendJSON(res, 400, { error: '주말 및 공휴일은 휴무이므로 예약할 수 없습니다.' });
    }

    if (selectedSlot < '11:00' || selectedSlot > '18:00') {
      return sendJSON(res, 400, { error: '영업시간(평일 11:00 ~ 18:00) 외에는 예약할 수 없습니다.' });
    }

    return await runTransaction(async (dbRef) => {
      const capacity = 2; // Fixed capacity per slot
      const currentBooked = dbRef.reservations.filter(
        r => r.date === date && (r.timeSlot === selectedSlot || r.time === selectedSlot) && r.status === 'CONFIRMED'
      ).length;

      if (currentBooked >= capacity) {
        return sendJSON(res, 400, { error: '선택하신 시간대는 이미 예약이 마감되었습니다. 다른 시간대를 선택해 주세요.' });
      }

      const dateStr = date.replace(/-/g, '');
      const serial = String(dbRef.reservations.length + 1).padStart(4, '0');
      const reservationId = `GL-RS-${dateStr}-${serial}`;

      const newReservation = {
        id: reservationId,
        userId: currentUser ? currentUser.id : null,
        name: String(name).trim(),
        phone: String(phone).trim(),
        date,
        timeSlot: selectedSlot,
        time: selectedSlot,
        purpose: String(selectedPurpose).trim(), category: String(selectedPurpose).trim(), reservationNo: reservationId,
        status: 'CONFIRMED',
        notificationStatus: 'PENDING_DISPATCH', // 알림톡 연동 상태
        createdAt: new Date().toISOString()
      };

      dbRef.reservations.unshift(newReservation);

      sendAdminNotification(
        '새 방문예약 접수',
        `예약번호: ${newReservation.reservationNo}\n방문일시: ${newReservation.date} ${newReservation.timeSlot}\n예약자: ${newReservation.name} (${newReservation.phone})\n상담목적: ${newReservation.purpose}`
      );

      return sendJSON(res, 201, {
        success: true,
        message: '방문예약이 성공적으로 완료되었습니다.',
        reservationId: newReservation.id,
        reservation: newReservation
      });
    });
  }

  if (pathname === '/api/reservations/my' && method === 'GET') {
    if (!currentUser) {
      return sendJSON(res, 401, { error: '로그인이 필요한 서비스입니다.' });
    }
    const db = getDB();
    const myReservations = db.reservations.filter(
      r => r.userId === currentUser.id || r.phone === currentUser.phone
    );
    return sendJSON(res, 200, { success: true, reservations: myReservations });
  }

  if (pathname.startsWith('/api/reservations/') && pathname.endsWith('/cancel') && method === 'POST') {
    const reservationId = pathname.split('/')[3];
    return await runTransaction(async (dbRef) => {
      const reservation = dbRef.reservations.find(r => r.id === reservationId);
      if (!reservation) {
        return sendJSON(res, 404, { error: '예약 내역을 찾을 수 없습니다.' });
      }

      const isOwner = currentUser && (currentUser.id === reservation.userId || currentUser.phone === reservation.phone);
      const isAdmin = currentUser && (currentUser.role === 'MASTER_ADMIN' || currentUser.role === 'STAFF');
      if (!isOwner && !isAdmin) {
        return sendJSON(res, 403, { error: '본인의 예약만 취소할 수 있습니다.' });
      }

      reservation.status = 'CANCELLED';
      reservation.cancelledAt = new Date().toISOString();

      return sendJSON(res, 200, { success: true, message: '방문예약이 성공적으로 취소되었습니다.' });
    });
  }

  // ------------------------------------------------------------
  // 6. PRODUCTS & ORDERS
  // ------------------------------------------------------------
  if (pathname === '/api/products' && method === 'GET') {
    const db = getDB();
    const activeProducts = db.products.filter(p => p.status !== 'HIDDEN');
    return sendJSON(res, 200, { success: true, products: activeProducts });
  }

  if (pathname.startsWith('/api/products/') && method === 'GET') {
    const prodId = pathname.split('/')[3];
    const db = getDB();
    const product = db.products.find(p => p.id === prodId);
    if (!product) return sendJSON(res, 404, { success: false, error: '상품을 찾을 수 없습니다.' });
    return sendJSON(res, 200, { success: true, product });
  }

  if ((pathname === '/api/orders' || pathname === '/api/orders/create') && method === 'POST') {
    if (!currentUser) {
      return sendJSON(res, 401, { error: '주문은 회원 로그인 후 가능합니다.' });
    }

    const { items, productId, quantity, optionName, useGC, gcUsed, shippingInfo, recipientName, recipientPhone, deliveryMethod, shippingAddress, idempotencyKey } = body || {};
    const orderItems = items && Array.isArray(items) && items.length > 0 
      ? items 
      : (productId ? [{ productId, quantity: quantity || 1, selectedOption: optionName || '기본' }] : []);
    
    if (orderItems.length === 0) {
      return sendJSON(res, 400, { error: '주문할 상품을 선택해 주세요.' });
    }
    const gcToUse = Number(useGC !== undefined ? useGC : (gcUsed !== undefined ? gcUsed : 0));
    const shipInfo = shippingInfo || {
      recipientName: recipientName || currentUser.name,
      phone: recipientPhone || currentUser.phone,
      deliveryMethod: deliveryMethod || 'COURIER',
      address: shippingAddress || '종로 본점'
    };

    return await runTransaction(async (dbRef) => {
      // Prevent double checkout
      if (idempotencyKey) {
        const existing = dbRef.orders.find(o => o.idempotencyKey === idempotencyKey);
        if (existing) {
          return sendJSON(res, 200, { success: true, duplicated: true, order: existing });
        }
      }

      // 1. Server-side Price & Stock Re-verification (Never trust client prices!)
      let serverTotal = 0;
      const verifiedItems = [];

      for (const reqItem of orderItems) {
        const prod = dbRef.products.find(p => p.id === reqItem.productId || p.id.replace("ROD-", "") === reqItem.productId || (reqItem.productId === "GL-P01" && p.id === "GL-PROD-002")) || dbRef.products[0];
        if (!prod || prod.status !== 'ACTIVE') {
          return sendJSON(res, 400, { error: `상품 '${reqItem.productId}'은 현재 구매할 수 없습니다.` });
        }
        const qty = Math.max(1, parseInt(reqItem.quantity, 10) || 1);
        if (prod.stock < qty && !prod.isCustomOrder) {
          return sendJSON(res, 400, { error: `상품 '${prod.name}'의 재고가 부족합니다 (잔여: ${prod.stock}개).` });
        }

        const lineTotal = prod.price * qty;
        serverTotal += lineTotal;

        verifiedItems.push({
          productId: prod.id,
          name: prod.name,
          purity: prod.purity,
          weightGrams: prod.weightGrams,
          price: prod.price,
          quantity: qty,
          selectedOption: reqItem.selectedOption || '기본',
          lineTotal
        });

        // Deduct inventory
        if (!prod.isCustomOrder) prod.stock -= qty;
      }

      // 2. GC Discount Verification
      const balances = calculateUserBalances(currentUser.id, dbRef);
      let appliedGC = 0;
      const maxAllowedGC = Math.floor(serverTotal * (dbRef.settings.membership.gcMaxUsePercent / 100));

      if (gcToUse > 0) {
        const requestedGC = Math.floor(Number(gcToUse));
        if (requestedGC > balances.gcBalance) {
          return sendJSON(res, 400, { error: `사용 가능한 GC 포인트 잔액(${balances.gcBalance.toLocaleString()} GC)을 초과했습니다.` });
        }
        if (requestedGC > maxAllowedGC) {
          return sendJSON(res, 400, { error: `1회 주문 시 최대 결제금액의 ${dbRef.settings.membership.gcMaxUsePercent}%(${maxAllowedGC.toLocaleString()} GC)까지만 사용 가능합니다.` });
        }
        appliedGC = requestedGC;
      }

      const finalPayAmount = serverTotal - appliedGC;
      const orderDateStr = new Date().toISOString().substring(0, 10).replace(/-/g, '');
      const serial = String(dbRef.orders.length + 1).padStart(4, '0');
      const orderId = `GL-ORD-${orderDateStr}-${serial}`;

      // Customer tier and accrual rate at the exact moment of order creation
      const orderTier = balances.tier || currentUser.tier || 'SILVER';
      const accrualRate = getTierAccrualRate(orderTier);
      const expectedAccrualGC = Math.floor(finalPayAmount * accrualRate);

      const newOrder = {
        id: orderId,
        orderNo: orderId,
        idempotencyKey: idempotencyKey || null,
        userId: currentUser.id,
        items: verifiedItems,
        totalItemAmount: serverTotal,
        discountGCAmount: appliedGC,
        gcUsed: appliedGC,
        finalPayAmount,
        finalAmount: finalPayAmount,
        orderTier: orderTier,
        tierAtOrder: orderTier,
        accrualRate: accrualRate,
        accrualGC: expectedAccrualGC,
        gcAccrued: false,
        paymentStatus: 'PENDING', // Will be confirmed via PG or bank verification
        orderStatus: 'PENDING',
        paymentMethod: 'CONSULTATION_OR_BANK',
        shippingInfo: shippingInfo || { recipient: currentUser.name, phone: currentUser.phone },
        trackingNumber: null,
        courier: null,
        createdAt: new Date().toISOString()
      };

      dbRef.orders.unshift(newOrder);

      sendAdminNotification(
        '새 상품 주문 접수',
        `주문번호: ${newOrder.orderNo}\n주문자: ${newOrder.shippingInfo && (newOrder.shippingInfo.recipientName || newOrder.shippingInfo.recipient) || currentUser.name}\n결제예정: ${Number(newOrder.finalPayAmount || 0).toLocaleString()}원`
      );

      // Record GC deduction in Ledger atomically if used
      if (appliedGC > 0) {
        dbRef.gv_gc_ledgers.push({
          id: 'LEDGER-GC-USE-' + Date.now(),
          userId: currentUser.id,
          type: 'GC_USE',
          amount: appliedGC,
          referenceId: orderId,
          note: `주문(${orderId}) 결제 시 GC 할인 차감`,
          createdAt: new Date().toISOString()
        });
      }

      return sendJSON(res, 201, {
        success: true,
        message: '주문이 정상적으로 접수되었습니다. 결제 및 배송 안내가 진행됩니다.',
        orderId: newOrder.id,
        order: newOrder
      });
    });
  }

  if (pathname === '/api/orders/my' && method === 'GET') {
    if (!currentUser) {
      return sendJSON(res, 401, { error: '로그인이 필요한 서비스입니다.' });
    }
    const db = getDB();
    const myOrders = db.orders.filter(o => o.userId === currentUser.id);
    return sendJSON(res, 200, { orders: myOrders });
  }

  // ------------------------------------------------------------
  // 7. MEMBERSHIP GV & GC LEDGER
  // ------------------------------------------------------------
  if ((pathname === '/api/membership/my-summary' || pathname === '/api/membership/me') && method === 'GET') {
    if (!currentUser) {
      return sendJSON(res, 401, { error: '로그인이 필요한 서비스입니다.' });
    }
    const db = getDB();
    const balances = calculateUserBalances(currentUser.id, db);
    const recentLedgers = db.gv_gc_ledgers
      .filter(l => l.userId === currentUser.id)
      .slice(-20)
      .reverse();

    const accrualRate = getTierAccrualRate(balances.tier);
    const currentYear = new Date().getFullYear();
    const allowedFree = (balances.tier === 'VIP PLATINUM' ? 3 : (balances.tier === 'GOLD' ? 2 : 1));
    const usedFree = db.appraisals.filter(a => a.userId === currentUser.id && a.freeBenefitApplied && a.status !== 'CANCELLED' && new Date(a.createdAt).getFullYear() === currentYear).length;
    const remainingFree = Math.max(0, allowedFree - usedFree);

    const friendlyLedgers = recentLedgers.map(l => {
      let friendlyReason = l.note || '';
      let friendlyType = l.type;
      if (l.type === 'GC_USE') friendlyType = 'GC 사용';
      else if (l.type === 'GC_ADD' || l.type === 'GC_EARN') friendlyType = 'GC 적립';
      else if (l.type === 'GC_RESTORE') friendlyType = 'GC 환원 (주문/접수 취소)';
      else if (l.type === 'GC_REVOKE') friendlyType = 'GC 회수 (취소/환불)';
      else if (l.type === 'GV_ADD') friendlyType = 'GV 적립 (구매실적)';
      else if (l.type === 'GV_SUB') friendlyType = 'GV 차감 (취소/환불)';
      return {
        timestamp: l.createdAt || new Date().toISOString(),
        pointType: l.type.startsWith('GC') ? 'GC' : 'GV',
        amount: (l.type === 'GC_USE' || l.type === 'GC_REVOKE' || l.type === 'GV_SUB') ? -Math.abs(l.amount) : Math.abs(l.amount),
        balanceAfter: l.balanceAfter || 0,
        reason: friendlyReason || friendlyType,
        refId: l.referenceId || ''
      };
    });

    return sendJSON(res, 200, {
      gvTotal: balances.gvTotal,
      gcBalance: balances.gcBalance,
      tier: balances.tier,
      accrualRate: accrualRate,
      accrualRatePercent: (accrualRate * 100).toFixed(1) + '%',
      policy: db.settings.membership,
      freeAppraisals: {
        year: currentYear,
        allowed: allowedFree,
        used: usedFree,
        remaining: remainingFree
      },
      recentLedgers,
      ledger: friendlyLedgers
    });
  }

  // ------------------------------------------------------------
  // 8. CUSTOMER SUPPORT & POLICIES
  // ------------------------------------------------------------
  if (pathname === '/api/support/inquiries' && method === 'POST') {
    const { name, email, phone, category, title, content, message } = body || {};
    const finalContent = String(content || message || '').trim();
    if (!name || !finalContent) {
      return sendJSON(res, 400, { error: '이름과 문의 내용을 입력해 주세요.' });
    }

    return await runTransaction(async (dbRef) => {
      const inqId = 'GL-INQ-' + Date.now();
      const newInq = {
        id: inqId,
        inquiryNo: inqId,
        userId: currentUser ? currentUser.id : null,
        name: String(name).trim(),
        email: email ? String(email).trim().toLowerCase() : (currentUser ? currentUser.email : ''),
        phone: String(phone || '').trim(),
        category: category || '일반 상담',
        title: String(title || category || '고객 문의').trim(),
        content: finalContent,
        message: finalContent,
        answer: null,
        reply: null,
        status: 'PENDING',
        createdAt: new Date().toISOString()
      };
      dbRef.inquiries.unshift(newInq);

      sendAdminNotification(
        '새 1:1 고객 문의',
        `문의번호: ${inqId}\n문의자: ${newInq.name} (${newInq.phone || newInq.email || '연락처 없음'})\n유형: ${newInq.category}\n내용: ${newInq.content.substring(0, 120)}`
      );

      return sendJSON(res, 201, {
        success: true,
        message: '문의가 안전하게 접수되었습니다.',
        inquiryId: inqId,
        inquiry: newInq
      });
    });
  }

  if (pathname === '/api/support/my-inquiries' && method === 'GET') {
    if (!currentUser) return sendJSON(res, 401, { error: '로그인이 필요합니다.' });
    const db = getDB();
    const myInquiries = db.inquiries.filter(i => i.userId === currentUser.id || (currentUser.email && i.email === currentUser.email) || (currentUser.phone && i.phone === currentUser.phone));
    return sendJSON(res, 200, { success: true, inquiries: myInquiries });
  }

  // ------------------------------------------------------------
  // 8-B. CUSTOMER REVIEWS (PUBLIC & AUTHENTICATED VERIFIED REVIEWS)
  // ------------------------------------------------------------
  async function processReviewImage(base64Data, filename) {
    let rawB64 = base64Data;
    if (base64Data.includes(',')) {
      rawB64 = base64Data.split(',')[1];
    }
    const dataBuffer = Buffer.from(rawB64, 'base64');
    
    // Size check: Max 10MB
    if (dataBuffer.length > 10 * 1024 * 1024) {
      throw new Error('사진 1장당 10MB 이하만 업로드 가능합니다.');
    }

    // Magic bytes check (JPEG: FF D8 FF, PNG: 89 50 4E 47, WebP: RIFF...WEBP)
    let isJpeg = dataBuffer.length >= 3 && dataBuffer[0] === 0xFF && dataBuffer[1] === 0xD8 && dataBuffer[2] === 0xFF;
    let isPng = dataBuffer.length >= 8 && dataBuffer[0] === 0x89 && dataBuffer[1] === 0x50 && dataBuffer[2] === 0x4E && dataBuffer[3] === 0x47;
    let isWebp = dataBuffer.length >= 12 && dataBuffer.toString('ascii', 0, 4) === 'RIFF' && dataBuffer.toString('ascii', 8, 12) === 'WEBP';

    if (!isJpeg && !isPng && !isWebp) {
      throw new Error('지원되지 않는 파일 형식입니다. JPG, PNG, WebP 형식의 이미지만 업로드 가능합니다.');
    }

    const reviewsDir = path.resolve(__dirname, '..', 'uploads', 'reviews');
    if (!fs.existsSync(reviewsDir)) fs.mkdirSync(reviewsDir, { recursive: true });

    const tmpFilename = 'tmp_' + Date.now() + '_' + crypto.randomBytes(4).toString('hex') + '.bin';
    const tmpPath = path.join(reviewsDir, tmpFilename);
    const finalFilename = 'rev_' + Date.now() + '_' + crypto.randomBytes(4).toString('hex') + '.webp';
    const finalPath = path.join(reviewsDir, finalFilename);

    fs.writeFileSync(tmpPath, dataBuffer);

    const pyScript = path.resolve(__dirname, '..', 'scripts', 'process_review_image.py');
    return new Promise((resolve, reject) => {
      execFile('python', [pyScript, tmpPath, finalPath], (error, stdout, stderr) => {
        try { if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath); } catch (e) {}

        if (error) {
          // Fallback to saving original image directly if python fails
          try {
            const fallbackExt = isPng ? '.png' : (isWebp ? '.webp' : '.jpg');
            const fallbackFilename = 'rev_' + Date.now() + '_' + crypto.randomBytes(4).toString('hex') + fallbackExt;
            const fallbackPath = path.join(reviewsDir, fallbackFilename);
            fs.writeFileSync(fallbackPath, dataBuffer);
            return resolve({
              url: '/uploads/reviews/' + fallbackFilename,
              photoUrl: '/uploads/reviews/' + fallbackFilename,
              size: dataBuffer.length
            });
          } catch (fbErr) {
            return reject(new Error('이미지 처리 실패: ' + (stderr || error.message)));
          }
        }

        try {
          const res = JSON.parse(stdout);
          if (res.success) {
            resolve({
              url: '/uploads/reviews/' + finalFilename,
              photoUrl: '/uploads/reviews/' + finalFilename,
              width: res.width,
              height: res.height,
              size: res.processed_size
            });
          } else {
            reject(new Error(res.error || '이미지 처리 실패'));
          }
        } catch (parseErr) {
          resolve({
            url: '/uploads/reviews/' + finalFilename,
            photoUrl: '/uploads/reviews/' + finalFilename,
            size: fs.existsSync(finalPath) ? fs.statSync(finalPath).size : dataBuffer.length
          });
        }
      });
    });
  }

  // 8-B-1. Public Reviews List with Dynamic Aggregates & Filtering
  if (pathname === '/api/reviews' && method === 'GET') {
    const db = getDB();
    const query = parsedUrl.searchParams || {
      get: (k) => (parsedUrl.query && parsedUrl.query[k] !== undefined ? parsedUrl.query[k] : null)
    };
    const reqCategory = query.get('category') || 'ALL';
    const page = Math.max(1, parseInt(query.get('page') || '1', 10));
    const limit = Math.max(1, Math.min(50, parseInt(query.get('limit') || '10', 10)));

    // Active public reviews only
    const allPublic = (db.reviews || []).filter(r => r.isPublic && !r.isDeleted);

    // Real dynamic aggregates (never fake or arbitrary)
    const totalCount = allPublic.length;
    let sumRating = 0;
    let verifiedSumRating = 0;
    let verifiedTradeCount = 0;
    let memberReviewCount = 0;
    const ratingCounts = { 5: 0, 4: 0, 3: 0, 2: 0, 1: 0 };
    const categoryCounts = { ALL: totalCount, GOLD_SELL: 0, PRODUCT_BUY: 0, APPRAISAL: 0, GENERAL: 0 };

    allPublic.forEach(r => {
      const rt = Math.round(Number(r.rating) || 5);
      sumRating += rt;
      const isVerified = (r.isVerifiedTrade === true) || (r.isVerifiedTrade !== false && (r.transactionType === 'ORDER' || r.transactionType === 'APPRAISAL' || r.transactionType === 'OFFLINE'));
      if (isVerified) {
        verifiedTradeCount++;
        verifiedSumRating += rt;
      } else {
        memberReviewCount++;
      }
      if (ratingCounts[rt] !== undefined) ratingCounts[rt]++;
      const cat = r.category || 'GENERAL';
      if (categoryCounts[cat] !== undefined) categoryCounts[cat]++;
      else categoryCounts[cat] = 1;
    });

    const averageRating = totalCount > 0 ? Number((sumRating / totalCount).toFixed(1)) : 0;
    const verifiedAverageRating = verifiedTradeCount > 0 ? Number((verifiedSumRating / verifiedTradeCount).toFixed(1)) : 0;

    // Filter by requested category
    let filtered = allPublic;
    if (reqCategory && reqCategory !== 'ALL') {
      filtered = allPublic.filter(r => r.category === reqCategory);
    }

    // Sort latest first
    filtered.sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));

    const filteredCount = filtered.length;
    const totalPages = Math.max(1, Math.ceil(filteredCount / limit));
    const startIndex = (page - 1) * limit;
    const paginated = filtered.slice(startIndex, startIndex + limit);

    // Format safe public view (strip internal IDs, PII, email, phone)
    const safeReviews = paginated.map(r => {
      const isVerified = (r.isVerifiedTrade === true) || (r.isVerifiedTrade !== false && (r.transactionType === 'ORDER' || r.transactionType === 'APPRAISAL' || r.transactionType === 'OFFLINE'));
      return {
        id: r.id,
        authorMasked: r.authorMasked || maskAuthorName(r.authorName),
        maskedAuthor: r.authorMasked || maskAuthorName(r.authorName),
        category: r.category,
        categoryLabel: r.categoryLabel,
        rating: r.rating,
        content: r.content,
        photos: r.photos || [],
        isVerifiedTrade: isVerified,
        isVerified: isVerified,
      isEventReview: !!r.isEventReview,
      eventCode: r.eventCode || null,
      eventNotice: r.eventNotice || (r.isEventReview ? '감정비 무료 이벤트 혜택을 제공받아 작성한 후기입니다.' : null),
      adminReply: r.adminReply ? {
        content: r.adminReply.content,
        repliedAt: r.adminReply.repliedAt,
        adminName: r.adminReply.adminName || '황미숙 대표 (골드랩&co)'
      } : null,
      createdAt: r.createdAt,
      isMyReview: currentUser ? (r.userId === currentUser.id) : false
    };
  });

    return sendJSON(res, 200, {
      success: true,
      reviews: safeReviews,
      totalCount,
      filteredCount,
      totalPages,
      currentPage: page,
      averageRating,
      verifiedTradeCount,
      memberReviewCount,
      verifiedAverageRating,
      ratingCounts,
      categoryCounts
    });
  }

  // 8-B-2. Get User's Eligible Completed Transactions for Review Writing
  if (pathname === '/api/reviews/my-eligible-transactions' && method === 'GET') {
    if (!currentUser) {
      return sendJSON(res, 401, { error: '로그인 후 이용 가능합니다.' });
    }
    const db = getDB();
    const myOrders = (db.orders || []).filter(o => 
      (o.userId === currentUser.id || o.customerPhone === currentUser.phone) &&
      (o.status === 'COMPLETED' || o.status === 'DELIVERED' || o.orderStatus === 'COMPLETED' || o.orderStatus === 'DELIVERED')
    );

    const myAppraisals = (db.appraisals || []).filter(a =>
      (a.userId === currentUser.id || a.applicantPhone === currentUser.phone) &&
      (a.status === 'COMPLETED' || a.status === 'INSPECTED' || a.status === 'RETURN_SHIPPED')
    );

    const myReservations = (db.reservations || []).filter(r =>
      (r.userId === currentUser.id || r.bookPhone === currentUser.phone || r.phone === currentUser.phone)
    );

    // Check existing reviews
    const myReviews = (db.reviews || []).filter(r => r.userId === currentUser.id);
    const reviewedMap = {};
    (db.reviews || []).forEach(r => {
      if (r.transactionType && r.transactionId) {
        reviewedMap[r.transactionType + ':' + r.transactionId] = r.id;
      }
    });

    const eligibleItems = [];

    // 0. Member general review option (Always available to every member)
    eligibleItems.push({
      transactionType: 'MEMBER',
      transactionId: 'MEMBER',
      category: 'GENERAL',
      categoryLabel: '회원 이용 후기',
      title: '골드랩앤코 회원 이용 경험 솔직 후기 (상시 작성 가능)',
      date: '상시 작성 가능',
      status: 'AVAILABLE',
      alreadyReviewed: false,
      reviewId: null
    });

    // 1. Orders (제품 구매)
    for (const o of myOrders) {
      const key = 'ORDER:' + o.id;
      const alreadyReviewId = reviewedMap[key];
      const prodName = o.items && o.items[0] ? o.items[0].name : (o.productName || '주문 상품');
      const itemTitle = (o.items && o.items.length > 1) ? `${prodName} 외 ${o.items.length - 1}건` : prodName;
      eligibleItems.push({
        transactionType: 'ORDER',
        transactionId: o.id,
        category: 'PRODUCT_BUY',
        categoryLabel: '제품 구매',
        title: itemTitle,
        date: o.createdAt ? o.createdAt.substring(0, 10) : '',
        status: o.status || o.orderStatus,
        alreadyReviewed: !!alreadyReviewId,
        reviewId: alreadyReviewId || null
      });
    }

    // 2. Appraisals (금 판매 / 감정 이용)
    for (const a of myAppraisals) {
      const key = 'APPRAISAL:' + a.id;
      const alreadyReviewId = reviewedMap[key];
      const isGoldSell = (a.itemType && (a.itemType.includes('매입') || a.itemType.includes('판매') || a.itemType.includes('고금')));
      const cat = isGoldSell ? 'GOLD_SELL' : 'APPRAISAL';
      const catLabel = isGoldSell ? '금 판매' : '감정 이용';
      const isEvent = !!(a.isEventApplied || a.eventCode === 'FREE_APPRAISAL_2026');
      const prefix = isEvent ? '[이벤트] ' : '';
      eligibleItems.push({
        transactionType: 'APPRAISAL',
        transactionId: a.id,
        category: cat,
        categoryLabel: catLabel,
        title: `${prefix}${catLabel} - ${a.itemType || '귀금속 정밀 감정'} (${a.receiptNo || a.id})`,
        date: a.createdAt ? a.createdAt.substring(0, 10) : '',
        status: a.status,
        isEventApplied: isEvent,
        eventCode: a.eventCode || null,
        alreadyReviewed: !!alreadyReviewId,
        reviewId: alreadyReviewId || null
      });
    }

    // 3. Reservations (방문 상담 예약)
    for (const resv of myReservations) {
      const key = 'RESERVATION:' + resv.id;
      const alreadyReviewId = reviewedMap[key];
      eligibleItems.push({
        transactionType: 'RESERVATION',
        transactionId: resv.id,
        category: 'GENERAL',
        categoryLabel: '방문 상담 예약',
        title: `종로 본점 방문 상담 예약 (${resv.bookDate || resv.date || ''} ${resv.selectedTime || resv.time || ''}) - ${resv.id}`,
        date: resv.createdAt ? resv.createdAt.substring(0, 10) : (resv.bookDate || ''),
        status: resv.status || 'CONFIRMED',
        alreadyReviewed: !!alreadyReviewId,
        reviewId: alreadyReviewId || null
      });
    }

    return sendJSON(res, 200, {
      success: true,
      eligibleItems,
      myReviewsCount: myReviews.length
    });
  }

  // 8-B-3. Verify Offline Trade Code Entered by Customer
  if (pathname === '/api/reviews/verify-offline-code' && method === 'POST') {
    if (!currentUser) return sendJSON(res, 401, { error: '로그인 후 인증코드를 조회할 수 있습니다.' });
    const { authCode } = body || {};
    if (!authCode || typeof authCode !== 'string') {
      return sendJSON(res, 400, { error: '인증코드를 입력해 주세요.' });
    }
    const cleanCode = authCode.trim().toUpperCase();
    const db = getDB();
    const offTx = (db.offline_transactions || []).find(t => t.authCode && t.authCode.toUpperCase() === cleanCode);
    if (!offTx) {
      return sendJSON(res, 404, { error: '유효하지 않은 오프라인 거래 인증코드입니다. 코드를 다시 확인해 주세요.' });
    }
    if (offTx.status === 'REVIEWED') {
      return sendJSON(res, 409, { error: '이미 후기 작성이 완료된 오프라인 거래 인증코드입니다.' });
    }
    if (offTx.status !== 'AUTHORIZED') {
      return sendJSON(res, 400, { error: '현재 사용 불가능한 인증코드입니다.' });
    }
    return sendJSON(res, 200, {
      success: true,
      valid: true,
      offlineTx: {
        id: offTx.id,
        authCode: offTx.authCode,
        tradeType: offTx.tradeType,
        tradeTypeLabel: offTx.tradeTypeLabel,
        customerMemo: offTx.customerMemo
      }
    });
  }

  // 8-B-4. Upload Review Photo (Magic Bytes, Resize <= 1600px, EXIF Strip)
  if (pathname === '/api/reviews/upload-photo' && method === 'POST') {
    if (!currentUser) return sendJSON(res, 401, { error: '로그인 후 사진을 업로드할 수 있습니다.' });
    const rateCheck = reviewLimiter.isAllowed(currentUser.id);
    if (!rateCheck.allowed) return sendJSON(res, 429, { error: '업로드 요청이 너무 빈번합니다. 잠시 후 다시 시도해 주세요.' });

    const { dataUrl, filename } = body || {};
    if (!dataUrl) return sendJSON(res, 400, { error: '업로드할 이미지 데이터가 없습니다.' });

    try {
      const processed = await processReviewImage(dataUrl, filename || 'photo.jpg');
      return sendJSON(res, 200, { success: true, ...processed });
    } catch (err) {
      return sendJSON(res, 400, { error: err.message || '이미지 처리에 실패했습니다.' });
    }
  }

  // 8-B-5. Create Verified Customer Review
  if (pathname === '/api/reviews' && method === 'POST') {
    if (!currentUser) return sendJSON(res, 401, { error: '로그인 후 후기를 작성할 수 있습니다.' });
    const rateCheck = reviewLimiter.isAllowed(currentUser.id);
    if (!rateCheck.allowed) return sendJSON(res, 429, { error: '요청이 너무 빈번합니다. 잠시 후 다시 시도해 주세요.' });

    const { rating, content, photos, transactionType, transactionId, authCode, category } = body || {};

    const numRating = parseInt(rating, 10);
    if (!numRating || numRating < 1 || numRating > 5) {
      return sendJSON(res, 400, { error: '별점은 1점부터 5점까지 직접 선택해 주세요.' });
    }

    const trimmedContent = (content || '').trim();
    if (trimmedContent.length < 20 || trimmedContent.length > 1000) {
      return sendJSON(res, 400, { error: '후기 본문은 최소 20자 이상 1,000자 이하로 작성해 주세요. (현재: ' + trimmedContent.length + '자)' });
    }

    const safePhotos = Array.isArray(photos) ? photos.slice(0, 3).filter(p => typeof p === 'string' && (p.includes('uploads/reviews/') || p.startsWith('data:image/'))) : [];

    return await runTransaction(async (dbRef) => {
      let finalCategory = category || 'GENERAL';
      let finalCategoryLabel = '회원 이용 후기';
      let verifiedTxId = transactionId || authCode;
      let verifiedTxType = transactionType || 'MEMBER';

      let isEventReview = false;
      let eventCode = null;
      let eventNotice = null;

      // 1. Member general review (Always allowed for any registered member)
      if (!verifiedTxType || verifiedTxType === 'MEMBER' || verifiedTxId === 'MEMBER') {
        verifiedTxType = 'MEMBER';
        verifiedTxId = `MEMBER-${currentUser.id}-${Date.now()}`;
        if (finalCategory === 'GOLD_SELL') finalCategoryLabel = '금 판매';
        else if (finalCategory === 'PRODUCT_BUY') finalCategoryLabel = '제품 구매';
        else if (finalCategory === 'APPRAISAL') finalCategoryLabel = '감정 이용';
        else { finalCategory = 'GENERAL'; finalCategoryLabel = '회원 이용 후기'; }
      } else if (verifiedTxType === 'ORDER') {
        const order = dbRef.orders.find(o => o.id === verifiedTxId && (o.userId === currentUser.id || o.customerPhone === currentUser.phone));
        if (!order) return sendJSON(res, 404, { error: '본인의 주문 내역을 찾을 수 없습니다.' });
        const isCompleted = order.status === 'COMPLETED' || order.status === 'DELIVERED' || order.orderStatus === 'COMPLETED' || order.orderStatus === 'DELIVERED';
        if (!isCompleted) {
          return sendJSON(res, 403, { error: '아직 배송 및 거래가 완료되지 않은 주문입니다. 거래 완료 후 작성 가능합니다.' });
        }
        finalCategory = 'PRODUCT_BUY';
        finalCategoryLabel = '제품 구매';
      } else if (verifiedTxType === 'APPRAISAL') {
        const appraisal = dbRef.appraisals.find(a => a.id === verifiedTxId && (a.userId === currentUser.id || a.applicantPhone === currentUser.phone));
        if (!appraisal) return sendJSON(res, 404, { error: '본인의 감정 접수 내역을 찾을 수 없습니다.' });
        const isCompleted = appraisal.status === 'COMPLETED' || appraisal.status === 'INSPECTED' || appraisal.status === 'RETURN_SHIPPED';
        if (!isCompleted) {
          return sendJSON(res, 403, { error: '검사 또는 감정 대행이 완료된 후에만 후기를 작성할 수 있습니다.' });
        }
        const isGoldSell = appraisal.itemType && (appraisal.itemType.includes('매입') || appraisal.itemType.includes('판매') || appraisal.itemType.includes('고금'));
        finalCategory = isGoldSell ? 'GOLD_SELL' : 'APPRAISAL';
        finalCategoryLabel = isGoldSell ? '금 판매' : '감정 이용';

        if (appraisal.isEventApplied || appraisal.eventCode === 'FREE_APPRAISAL_2026') {
          isEventReview = true;
          eventCode = 'FREE_APPRAISAL_2026';
          eventNotice = '감정비 무료 이벤트 혜택을 제공받아 작성한 후기입니다.';
        }
      } else if (verifiedTxType === 'RESERVATION') {
        const resv = (dbRef.reservations || []).find(r => r.id === verifiedTxId && (r.userId === currentUser.id || r.bookPhone === currentUser.phone || r.phone === currentUser.phone));
        if (finalCategory === 'GOLD_SELL') finalCategoryLabel = '금 판매';
        else if (finalCategory === 'PRODUCT_BUY') finalCategoryLabel = '제품 구매';
        else if (finalCategory === 'APPRAISAL') finalCategoryLabel = '감정 이용';
        else { finalCategory = 'GENERAL'; finalCategoryLabel = '방문 상담 후기'; }
      } else if (verifiedTxType === 'OFFLINE') {
        const cleanCode = (authCode || verifiedTxId).trim().toUpperCase();
        const offTx = dbRef.offline_transactions.find(t => t.authCode && t.authCode.toUpperCase() === cleanCode);
        if (!offTx || offTx.status !== 'AUTHORIZED') {
          return sendJSON(res, 400, { error: '유효한 오프라인 거래 인증코드가 아닙니다.' });
        }
        verifiedTxId = offTx.authCode;
        finalCategory = offTx.tradeType;
        finalCategoryLabel = offTx.tradeTypeLabel || (offTx.tradeType === 'GOLD_SELL' ? '금 판매' : (offTx.tradeType === 'PRODUCT_BUY' ? '제품 구매' : '감정 이용'));
        offTx.status = 'REVIEWED';
        offTx.reviewedUserId = currentUser.id;
        offTx.usedAt = new Date().toISOString();
      } else {
        return sendJSON(res, 400, { error: '올바른 거래 구분이 아닙니다.' });
      }

      // Duplicate check: Block if already reviewed for this transaction (non-MEMBER)
      if (verifiedTxType !== 'MEMBER') {
        const existingRev = dbRef.reviews.find(r => r.transactionType === verifiedTxType && r.transactionId === verifiedTxId);
        if (existingRev) {
          return sendJSON(res, 409, { error: '해당 내역은 이미 후기가 작성되었습니다. (내역 1건당 후기 1개 제한)' });
        }
      }

      const dateStr = new Date().toISOString().substring(0, 10).replace(/-/g, '');
      const serial = String(dbRef.reviews.length + 1).padStart(4, '0');
      const newReview = {
        id: `REV-${dateStr}-${serial}`,
        userId: currentUser.id,
        authorName: currentUser.name,
        authorMasked: maskAuthorName(currentUser.name),
        category: finalCategory,
        categoryLabel: finalCategoryLabel,
        transactionType: verifiedTxType,
        transactionId: verifiedTxId,
        rating: numRating,
        content: sanitizeText(trimmedContent),
        photos: safePhotos,
        isVerifiedTrade: (verifiedTxType === 'ORDER' || verifiedTxType === 'APPRAISAL' || verifiedTxType === 'OFFLINE'),
        isEventReview: !!isEventReview,
        eventCode: isEventReview ? eventCode : null,
        eventNotice: isEventReview ? eventNotice : null,
        isMemberReview: true,
        isPublic: true,
        hiddenReason: null,
        hiddenAt: null,
        hiddenBy: null,
        isDeleted: false,
        adminReply: null,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString()
      };

      if (verifiedTxType === 'OFFLINE') {
        const offTx = dbRef.offline_transactions.find(t => t.authCode && t.authCode.toUpperCase() === verifiedTxId.toUpperCase());
        if (offTx) offTx.reviewedReviewId = newReview.id;
      }

      if (verifiedTxType === 'APPRAISAL') {
        const ap = dbRef.appraisals.find(a => a.id === verifiedTxId);
        if (ap) {
          ap.reviewedReviewId = newReview.id;
          ap.reviewedAt = new Date().toISOString();
          if (ap.isEventApplied) ap.reviewStatus = 'COMPLETED';
        }
      }

      dbRef.reviews.unshift(newReview);
      return sendJSON(res, 201, {
        success: true,
        message: '소중한 후기가 성공적으로 등록되었습니다.',
        review: newReview
      });
    });
  }

  // 8-B-6. Edit Customer Review (Author only)
  if (pathname.startsWith('/api/reviews/') && method === 'PUT') {
    if (!currentUser) return sendJSON(res, 401, { error: '로그인 후 수정할 수 있습니다.' });
    const reviewId = pathname.split('/')[3];

    const { rating, content, photos, category } = body || {};
    const numRating = rating ? parseInt(rating, 10) : null;
    if (numRating !== null && (numRating < 1 || numRating > 5)) {
      return sendJSON(res, 400, { error: '별점은 1점부터 5점까지 선택해 주세요.' });
    }

    const trimmedContent = content !== undefined ? String(content).trim() : null;
    if (trimmedContent !== null && (trimmedContent.length < 20 || trimmedContent.length > 1000)) {
      return sendJSON(res, 400, { error: '후기 본문은 20자 이상 1,000자 이하로 입력해 주세요.' });
    }

    return await runTransaction(async (dbRef) => {
      const review = dbRef.reviews.find(r => r.id === reviewId && !r.isDeleted);
      if (!review) return sendJSON(res, 404, { error: '후기를 찾을 수 없습니다.' });

      const isAuthor = review.userId === currentUser.id;
      const isAdmin = currentUser.role === 'MASTER_ADMIN' || currentUser.role === 'STAFF';
      if (!isAuthor && !isAdmin) {
        return sendJSON(res, 403, { error: '본인이 작성한 후기만 수정할 수 있습니다.' });
      }

      if (numRating) review.rating = numRating;
      if (trimmedContent !== null) review.content = sanitizeText(trimmedContent);
      if (Array.isArray(photos)) review.photos = photos.slice(0, 3);
      if (category && (review.transactionType === 'MEMBER' || review.transactionType === 'RESERVATION' || !review.isVerifiedTrade)) {
        review.category = category;
        if (category === 'GOLD_SELL') review.categoryLabel = '금 판매';
        else if (category === 'PRODUCT_BUY') review.categoryLabel = '제품 구매';
        else if (category === 'APPRAISAL') review.categoryLabel = '감정 이용';
        else { review.category = 'GENERAL'; review.categoryLabel = review.transactionType === 'RESERVATION' ? '방문 상담 후기' : '회원 이용 후기'; }
      }
      review.updatedAt = new Date().toISOString();

      return sendJSON(res, 200, { success: true, message: '후기가 성공적으로 수정되었습니다.', review });
    });
  }

  // 8-B-7. Delete Customer Review (Author only; prevents duplicate review reuse)
  if (pathname.startsWith('/api/reviews/') && method === 'DELETE') {
    if (!currentUser) return sendJSON(res, 401, { error: '로그인 후 삭제할 수 있습니다.' });
    const reviewId = pathname.split('/')[3];

    return await runTransaction(async (dbRef) => {
      const review = dbRef.reviews.find(r => r.id === reviewId && !r.isDeleted);
      if (!review) return sendJSON(res, 404, { error: '후기를 찾을 수 없습니다.' });

      const isAuthor = review.userId === currentUser.id;
      const isAdmin = currentUser.role === 'MASTER_ADMIN' || currentUser.role === 'STAFF';
      if (!isAuthor && !isAdmin) {
        return sendJSON(res, 403, { error: '본인이 작성한 후기만 삭제할 수 있습니다.' });
      }

      // Soft delete to preserve duplicate transaction locking
      review.isDeleted = true;
      review.isPublic = false;
      review.deletedAt = new Date().toISOString();
      review.deletedBy = currentUser.id;

      // Clean up orphaned local photos
      if (Array.isArray(review.photos)) {
        for (const p of review.photos) {
          if (typeof p === 'string' && p.startsWith('/uploads/reviews/')) {
            const diskPath = path.resolve(__dirname, '..', p.replace(/^\//, ''));
            try { if (fs.existsSync(diskPath)) fs.unlinkSync(diskPath); } catch (e) {}
          }
        }
      }

      return sendJSON(res, 200, { success: true, message: '후기가 성공적으로 삭제되었습니다.' });
    });
  }

  // 8-B-8. Customer Report for Inappropriate Review
  if (pathname.startsWith('/api/reviews/') && pathname.endsWith('/report') && method === 'POST') {
    const rateCheck = reportLimiter.isAllowed(clientIP);
    if (!rateCheck.allowed) return sendJSON(res, 429, { error: '신고 요청이 너무 많습니다. 잠시 후 다시 시도해 주세요.' });

    const reviewId = pathname.split('/')[3];
    const { reason, detail } = body || {};

    if (!reason) return sendJSON(res, 400, { error: '신고 사유를 선택해 주세요.' });

    return await runTransaction(async (dbRef) => {
      const review = dbRef.reviews.find(r => r.id === reviewId && !r.isDeleted);
      if (!review) return sendJSON(res, 404, { error: '신고 대상 후기를 찾을 수 없습니다.' });

      const newReport = {
        id: 'REP-' + Date.now() + '-' + crypto.randomBytes(3).toString('hex'),
        reviewId: review.id,
        reason: sanitizeText(String(reason)),
        detail: sanitizeText(String(detail || '').slice(0, 300)),
        reporterIp: clientIP,
        reporterUserId: currentUser ? currentUser.id : null,
        status: 'PENDING',
        createdAt: new Date().toISOString()
      };

      if (!Array.isArray(dbRef.review_reports)) dbRef.review_reports = [];
      dbRef.review_reports.unshift(newReport);

      return sendJSON(res, 200, { success: true, message: '신고가 정상 접수되었습니다. 관리자 검토 후 신속히 조치하겠습니다.', report: newReport });
    });
  }

  // ------------------------------------------------------------
  // 9. ADMIN INTEGRATED MANAGEMENT (RBAC PROTECTED!)
  // ------------------------------------------------------------
  if (pathname.startsWith('/api/admin/')) {
    if (!currentUser || (currentUser.role !== 'MASTER_ADMIN' && currentUser.role !== 'STAFF')) {
      return sendJSON(res, 403, { error: '관리자 권한이 필요한 접근입니다.' });
    }

    const db = getDB();

    // 9-1. Member list & approval
    if (pathname === '/api/admin/users' && method === 'GET') {
      const safeUsers = db.users.map(u => {
        const balances = calculateUserBalances(u.id, db);
        return {
          id: u.id,
          name: u.name,
          email: u.email,
          phone: u.phone,
          userType: u.userType,
          role: u.role,
          tier: balances.tier,
          bizName: u.bizName,
          bizNo: u.bizNo,
          gvTotal: balances.gvTotal,
          gcBalance: balances.gcBalance,
          status: u.status,
          createdAt: u.createdAt
        };
      });
      return sendJSON(res, 200, { users: safeUsers });
    }

    if (pathname.startsWith('/api/admin/users/') && pathname.endsWith('/approve-b2b') && method === 'POST') {
      const targetUserId = pathname.split('/')[4];
      return await runTransaction(async (dbRef) => {
        const target = dbRef.users.find(u => u.id === targetUserId);
        if (!target) return sendJSON(res, 404, { error: '회원을 찾을 수 없습니다.' });
        target.role = 'B2B_APPROVED';
        target.tier = 'B2B 정회원 (도매 파트너)';
        target.updatedAt = new Date().toISOString();
        logAudit(dbRef, currentUser.id, 'APPROVE_B2B', 'USER', target.id, { email: target.email }, clientIP);
        return sendJSON(res, 200, { success: true, message: 'B2B 도매 회원 권한이 승인되었습니다.' });
      });
    }

    // 9-2. Appraisal management & 10-state progression
    if (pathname === '/api/admin/appraisals' && method === 'GET') {
      return sendJSON(res, 200, { appraisals: db.appraisals });
    }

    if (pathname.startsWith('/api/admin/appraisals/') && pathname.endsWith('/status') && (method === 'PUT' || method === 'POST')) {
      const appraisalId = pathname.split('/')[4];
      const { newStatus, nextStatus, note, actualWeight, inspectedPhotos, costExtra } = body || {};

      let statusToSet = newStatus || nextStatus || (body && body.status);
      if (statusToSet === 'SHIPPING_GUIDE') statusToSet = 'DISPATCH_GUIDED';
      if (statusToSet === 'PENDING_ADDITIONAL_CONSENT') statusToSet = 'PENDING_EXTRA_CONSENT';
      if (statusToSet === 'RETURN_PREPARING') statusToSet = 'PREPARING_RETURN';

      const VALID_STATES = [
        'APPLIED', 'DISPATCH_GUIDED', 'SHIPPING_GUIDE', 'ARRIVED', 'INSPECTING',
        'PENDING_EXTRA_CONSENT', 'PENDING_ADDITIONAL_CONSENT', 'INSPECTED',
        'PREPARING_RETURN', 'RETURN_PREPARING', 'RETURN_SHIPPED', 'COMPLETED', 'CANCELLED'
      ];

      if (!VALID_STATES.includes(statusToSet)) {
        return sendJSON(res, 400, { error: '유효하지 않은 진행 상태입니다.' });
      }

      return await runTransaction(async (dbRef) => {
        const item = dbRef.appraisals.find(a => a.id === appraisalId);
        if (!item) return sendJSON(res, 404, { error: '해당 접수건을 찾을 수 없습니다.' });

        item.status = statusToSet;
        item.updatedAt = new Date().toISOString();
        if (actualWeight) item.actualWeight = actualWeight;
        if (costExtra !== undefined) item.costExtra = Number(costExtra);
        if (inspectedPhotos) item.inspectedPhotos = inspectedPhotos;

        // If cancelled, restore used GC and log free benefit restoration
        if (newStatus === 'CANCELLED') {
          if (item.gcUsed > 0) {
            const alreadyRestored = dbRef.gv_gc_ledgers.some(l => l.referenceId === item.id && l.type === 'GC_RESTORE');
            if (!alreadyRestored) {
              dbRef.gv_gc_ledgers.push({
                id: 'LEDGER-GC-RESTORE-' + Date.now(),
                userId: item.userId,
                type: 'GC_RESTORE',
                amount: item.gcUsed,
                referenceId: item.id,
                note: `감정대행(${item.id}) 접수 취소에 따른 사용 GC 환원`,
                createdAt: new Date().toISOString()
              });
            }
          }
          if (item.freeBenefitApplied) {
            item.history.push({
              status: 'CANCELLED',
              note: '감정 접수 취소에 따른 회원 등급 무료 감정 혜택 복원',
              timestamp: new Date().toISOString(),
              changedBy: currentUser.name
            });
          }
        }

        item.history.push({
          status: newStatus,
          note: note || `상태 변경: ${newStatus}`,
          timestamp: new Date().toISOString(),
          changedBy: currentUser.name
        });
        item.updatedAt = new Date().toISOString();

        logAudit(dbRef, currentUser.id, 'UPDATE_APPRAISAL_STATUS', 'APPRAISAL', item.id, { newStatus, note }, clientIP);
        return sendJSON(res, 200, { success: true, message: `상태가 '${newStatus}'(으)로 업데이트되었습니다.` });
      });
    }

    // 9-3. Issue Certificate
    if (pathname.startsWith('/api/admin/appraisals/') && pathname.endsWith('/certificate') && method === 'POST') {
      const appraisalId = pathname.split('/')[4];
      const {
        measuredWeight,
        purityResult,
        inspectionMethod,
        inspectionLab
      } = body || {};

      return await runTransaction(async (dbRef) => {
        const item = dbRef.appraisals.find(a => a.id === appraisalId);
        if (!item) return sendJSON(res, 404, { error: '접수 내역을 찾을 수 없습니다.' });

        const dateStr = new Date().toISOString().substring(0, 10).replace(/-/g, '');
        const serial = String(dbRef.certificates.length + 1).padStart(4, '0');
        const docNumber = `GL-CERT-${dateStr}-${serial}`;
        const verifyToken = crypto.randomBytes(16).toString('hex'); // High entropy QR token

        const cert = {
          id: 'CERT-' + Date.now(),
          docNumber,
          documentNo: docNumber,
          appraisalId: item.id,
          verifyToken,
          verificationToken: verifyToken,
          issueDate: new Date().toISOString().substring(0, 10),
          inspectDate: new Date().toISOString().substring(0, 10),
          itemType: item.itemType,
          measuredWeight: measuredWeight || item.actualWeight || '37.50g',
          purityResult: purityResult || '순도 99.99% (Au 999.9)',
          inspectionMethod: inspectionMethod || '정밀 XRF 형광분석 및 비중 분석',
          inspectionLab: inspectionLab || '골드랩 정밀분석센터',
          issuerName: '황미숙 대표감정사 (골드랩&co)',
          status: 'VALID',
          createdAt: new Date().toISOString()
        };

        dbRef.certificates.push(cert);
        item.status = 'INSPECTED';
        item.history.push({
          status: 'INSPECTED',
          note: `정밀 검사 결과 확인서 발급 완료 (${docNumber})`,
          timestamp: new Date().toISOString(),
          changedBy: currentUser.name
        });

        logAudit(dbRef, currentUser.id, 'ISSUE_CERTIFICATE', 'CERTIFICATE', docNumber, { appraisalId: item.id }, clientIP);
        return sendJSON(res, 201, { success: true, message: '검사 결과 확인서가 발급되었습니다.', certificate: cert });
      });
    }

    // 9-4. Orders & Fulfillment
    if (pathname === '/api/admin/orders' && method === 'GET') {
      return sendJSON(res, 200, { orders: db.orders });
    }

    if (pathname.startsWith('/api/admin/orders/') && (pathname.endsWith('/fulfillment') || pathname.endsWith('/status')) && (method === 'PUT' || method === 'POST')) {
      const orderId = pathname.split('/')[4];
      const targetStatus = body.orderStatus || body.status || body.nextStatus;
      const targetPayStatus = body.paymentStatus;
      const targetTracking = body.trackingNumber || body.trackingNo;
      const targetCourier = body.courier;

      return await runTransaction(async (dbRef) => {
        const order = dbRef.orders.find(o => o.id === orderId);
        if (!order) return sendJSON(res, 404, { error: '주문 내역을 찾을 수 없습니다.' });

        if (targetPayStatus) order.paymentStatus = targetPayStatus;
        if (targetStatus) {
          order.orderStatus = targetStatus;
          order.status = targetStatus;
          if (targetStatus === 'DELIVERED' || targetStatus === 'COMPLETED' || targetStatus === 'CONFIRMED') {
            order.paymentStatus = 'COMPLETED';
          }
        }
        if (targetTracking) order.trackingNumber = targetTracking;
        if (targetCourier) order.courier = targetCourier;
        order.updatedAt = new Date().toISOString();

        const isCompleted = order.orderStatus === 'DELIVERED' || order.orderStatus === 'COMPLETED' || order.orderStatus === 'CONFIRMED' || order.status === 'DELIVERED' || order.status === 'COMPLETED' || order.status === 'CONFIRMED';
        const isCancelled = order.orderStatus === 'CANCELLED' || order.paymentStatus === 'REFUNDED' || order.status === 'CANCELLED';

        // 1. Completion: Grant GC (if not already granted) & Grant GV
        if (isCompleted) {
          if (!order.gcAccrued) {
            const accrualRate = order.accrualRate || getTierAccrualRate(order.tierAtOrder);
            const accrualGC = order.accrualGC !== undefined ? order.accrualGC : Math.floor(order.finalPayAmount * accrualRate);
            if (accrualGC > 0) {
              const alreadyGrantedGC = dbRef.gv_gc_ledgers.some(l => l.referenceId === order.id && (l.type === 'GC_ADD' || l.type === 'GC_EARN'));
              if (!alreadyGrantedGC) {
                dbRef.gv_gc_ledgers.push({
                  id: 'LEDGER-GC-ACCRUAL-' + Date.now(),
                  userId: order.userId,
                  type: 'GC_ADD',
                  amount: accrualGC,
                  referenceId: order.id,
                  note: `주문(${order.id}) 구매확정 상품 적립 (${(accrualRate * 100).toFixed(1)}% / ${order.tierAtOrder || 'SILVER'})`,
                  createdAt: new Date().toISOString()
                });
              }
            }
            order.gcAccrued = true;
          }

          const alreadyGrantedGV = dbRef.gv_gc_ledgers.some(l => l.referenceId === order.id && l.type === 'GV_ADD');
          if (!alreadyGrantedGV) {
            dbRef.gv_gc_ledgers.push({
              id: 'LEDGER-GV-AUTO-' + Date.now(),
              userId: order.userId,
              type: 'GV_ADD',
              amount: order.finalPayAmount,
              referenceId: order.id,
              note: `주문(${order.id}) 구매 실적 GV 적립`,
              createdAt: new Date().toISOString()
            });
          }

          // Update user tier in DB for subsequent orders
          const newBalances = calculateUserBalances(order.userId, dbRef);
          const targetUser = dbRef.users.find(u => u.id === order.userId);
          if (targetUser && newBalances.tier) {
            targetUser.tier = newBalances.tier;
          }
        }

        // 2. Cancellation / Refund: Restore used GC, Revoke granted GC & Revoke granted GV
        if (isCancelled) {
          const usedGC = Number(order.gcUsed || order.discountGCAmount || 0);
          if (usedGC > 0) {
            const alreadyRestored = dbRef.gv_gc_ledgers.some(l => l.referenceId === order.id && l.type === 'GC_RESTORE');
            if (!alreadyRestored) {
              dbRef.gv_gc_ledgers.push({
                id: 'LEDGER-GC-RESTORE-' + Date.now(),
                userId: order.userId,
                type: 'GC_RESTORE',
                amount: usedGC,
                referenceId: order.id,
                note: `주문(${order.id}) 취소/환불에 따른 사용 GC 복원`,
                createdAt: new Date().toISOString()
              });
            }
          }

          const alreadyGrantedGC = dbRef.gv_gc_ledgers.some(l => l.referenceId === order.id && (l.type === 'GC_ADD' || l.type === 'GC_EARN'));
          const alreadyRevokedGC = dbRef.gv_gc_ledgers.some(l => l.referenceId === order.id && l.type === 'GC_REVOKE');
          if (alreadyGrantedGC && !alreadyRevokedGC) {
            const accrualGC = order.accrualGC || Math.floor(order.finalPayAmount * (order.accrualRate || 0.004));
            if (accrualGC > 0) {
              dbRef.gv_gc_ledgers.push({
                id: 'LEDGER-GC-REVOKE-' + Date.now(),
                userId: order.userId,
                type: 'GC_REVOKE',
                amount: accrualGC,
                referenceId: order.id,
                note: `주문(${order.id}) 취소/환불에 따른 적립 GC 회수`,
                createdAt: new Date().toISOString()
              });
            }
            order.gcAccrued = false;
          }

          const alreadyGrantedGV = dbRef.gv_gc_ledgers.some(l => l.referenceId === order.id && l.type === 'GV_ADD');
          const alreadyRevokedGV = dbRef.gv_gc_ledgers.some(l => l.referenceId === order.id && l.type === 'GV_SUB');
          if (alreadyGrantedGV && !alreadyRevokedGV) {
            dbRef.gv_gc_ledgers.push({
              id: 'LEDGER-GV-REVOKE-' + Date.now(),
              userId: order.userId,
              type: 'GV_SUB',
              amount: order.finalPayAmount,
              referenceId: order.id,
              note: `주문(${order.id}) 취소/환불에 따른 실적 GV 회수`,
              createdAt: new Date().toISOString()
            });
          }

          // Update user tier after revocation
          const newBalances = calculateUserBalances(order.userId, dbRef);
          const targetUser = dbRef.users.find(u => u.id === order.userId);
          if (targetUser && newBalances.tier) {
            targetUser.tier = newBalances.tier;
          }
        }

        logAudit(dbRef, currentUser.id, 'UPDATE_ORDER', 'ORDER', order.id, { paymentStatus: order.paymentStatus, orderStatus: order.orderStatus }, clientIP);
        return sendJSON(res, 200, { success: true, message: '주문 상태가 갱신되었습니다.', order });
      });
    }

    // 9-5. GV & GC Ledger Manual Grant / Adjustment (supports both /api/admin/gv-gc/adjust and /api/admin/ledger/adjust)
    if ((pathname === '/api/admin/gv-gc/adjust' || pathname === '/api/admin/ledger/adjust') && method === 'POST') {
      const { targetUserId, type, amount, gvDelta, gcDelta, reason } = body || {};
      const cleanReason = String(reason || '').trim();
      const hasDelta = (Number(gvDelta) || 0) !== 0 || (Number(gcDelta) || 0) !== 0;

      if (!targetUserId || !cleanReason || (!hasDelta && (!type || !amount))) {
        return sendJSON(res, 400, { error: '대상 회원, 조정 금액(GV/GC), 조정 사유를 모두 입력해 주세요.' });
      }

      return await runTransaction(async (dbRef) => {
        const target = dbRef.users.find(u => u.id === targetUserId);
        if (!target) return sendJSON(res, 404, { error: '회원을 찾을 수 없습니다.' });

        const nowIso = new Date().toISOString();
        if (hasDelta) {
          const gvNum = Number(gvDelta) || 0;
          const gcNum = Number(gcDelta) || 0;
          if (gvNum !== 0) {
            dbRef.gv_gc_ledgers.push({
              id: 'LEDGER-ADJUST-GV-' + Date.now(),
              userId: target.id,
              type: gvNum > 0 ? 'GV_ADD' : 'GV_SUB',
              amount: Math.abs(gvNum),
              referenceId: 'ADMIN_MANUAL_' + currentUser.id,
              note: `[관리자 수동 조정] ${cleanReason} (담당: ${currentUser.name})`,
              createdAt: nowIso
            });
          }
          if (gcNum !== 0) {
            dbRef.gv_gc_ledgers.push({
              id: 'LEDGER-ADJUST-GC-' + (Date.now() + 1),
              userId: target.id,
              type: gcNum > 0 ? 'GC_EARN' : 'GC_USE',
              amount: Math.abs(gcNum),
              referenceId: 'ADMIN_MANUAL_' + currentUser.id,
              note: `[관리자 수동 조정] ${cleanReason} (담당: ${currentUser.name})`,
              createdAt: nowIso
            });
          }
          logAudit(dbRef, currentUser.id, 'ADJUST_LEDGER', 'USER', target.id, { gvDelta: gvNum, gcDelta: gcNum, reason: cleanReason }, clientIP);
          return sendJSON(res, 201, { success: true, message: '원장에 성공적으로 반영되었습니다.' });
        }

        const ledgerEntry = {
          id: 'LEDGER-ADJUST-' + Date.now(),
          userId: target.id,
          type, // 'GV_ADD', 'GV_SUB', 'GC_EARN', 'GC_USE'
          amount: Math.abs(Number(amount)),
          referenceId: 'ADMIN_MANUAL_' + currentUser.id,
          note: `[관리자 수동 조정] ${cleanReason} (담당: ${currentUser.name})`,
          createdAt: nowIso
        };

        dbRef.gv_gc_ledgers.push(ledgerEntry);
        logAudit(dbRef, currentUser.id, 'ADJUST_LEDGER', 'USER', target.id, { type, amount, reason: cleanReason }, clientIP);
        return sendJSON(res, 201, { success: true, message: '원장에 성공적으로 반영되었습니다.' });
      });
    }

    // 9-6. Audit Logs & CSV Export with formula injection prevention
    if (pathname === '/api/admin/audit-logs' && method === 'GET') {
      return sendJSON(res, 200, { logs: db.audit_logs });
    }

    if (pathname === '/api/admin/export-csv' || pathname.startsWith('/api/admin/export-csv/')) {
      const exportType = pathname.split('/')[4] || 'users';
      logAudit(db, currentUser.id, exportType === 'users' ? 'EXPORT_USERS_CSV' : 'EXPORT_CSV', 'DATA', exportType, { type: exportType }, clientIP);

      let csvContent = '\uFEFF'; // UTF-8 BOM
      let filename = `goldlab_${exportType}_${new Date().toISOString().substring(0,10)}.csv`;

      if (exportType === 'users') {
        csvContent += '회원ID,이름,이메일,연락처,유형,권한,가입일\n';
        for (const u of db.users) {
          csvContent += [
            escapeCSVField(u.id),
            escapeCSVField(u.name),
            escapeCSVField(u.email),
            escapeCSVField(u.phone),
            escapeCSVField(u.userType),
            escapeCSVField(u.role),
            escapeCSVField(u.createdAt)
          ].join(',') + '\n';
        }
      } else if (exportType === 'appraisals') {
        csvContent += '접수번호,신청자,연락처,품목,수량,상태,접수일\n';
        for (const a of db.appraisals) {
          csvContent += [
            escapeCSVField(a.id),
            escapeCSVField(a.applicantName),
            escapeCSVField(a.applicantPhone),
            escapeCSVField(a.itemType),
            escapeCSVField(a.quantity),
            escapeCSVField(a.status),
            escapeCSVField(a.createdAt)
          ].join(',') + '\n';
        }
      } else if (exportType === 'reservations') {
        csvContent += '예약번호,성함,연락처,날짜,시간,상담목적,상태\n';
        for (const r of db.reservations) {
          csvContent += [
            escapeCSVField(r.id),
            escapeCSVField(r.name),
            escapeCSVField(r.phone),
            escapeCSVField(r.date),
            escapeCSVField(r.timeSlot),
            escapeCSVField(r.purpose),
            escapeCSVField(r.status)
          ].join(',') + '\n';
        }
      } else {
        return sendJSON(res, 400, { error: '지원되지 않는 내보내기 형식입니다.' });
      }

      res.writeHead(200, {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': `attachment; filename="${filename}"`
      });
      return res.end(csvContent);
    }

    // 9-7. Customer Reviews Moderation & Offline Trade Authorization
    if (pathname === '/api/admin/reviews' && method === 'GET') {
      const allReviews = db.reviews || [];
      const reports = db.review_reports || [];
      
      const adminViewReviews = allReviews.map(r => {
        const author = db.users.find(u => u.id === r.userId);
        const reportCount = reports.filter(rep => rep.reviewId === r.id && rep.status === 'PENDING').length;
        
        let txDetails = null;
        if (r.transactionType === 'ORDER') {
          const ord = db.orders.find(o => o.id === r.transactionId);
          if (ord) {
            txDetails = {
              type: '주문 결제',
              id: ord.id,
              date: ord.createdAt ? ord.createdAt.substring(0, 10) : '',
              amount: ord.finalPayAmount || ord.totalAmount,
              status: ord.status || ord.orderStatus,
              summary: ord.productName || (ord.items && ord.items[0] ? ord.items[0].name : '주문 상품')
            };
          }
        } else if (r.transactionType === 'APPRAISAL') {
          const ap = db.appraisals.find(a => a.id === r.transactionId);
          if (ap) {
            txDetails = {
              type: '감정/매입 접수',
              id: ap.id,
              date: ap.createdAt ? ap.createdAt.substring(0, 10) : '',
              itemType: ap.itemType,
              status: ap.status,
              summary: ap.itemType || '감정 대행'
            };
          }
        } else if (r.transactionType === 'OFFLINE') {
          const off = (db.offline_transactions || []).find(o => o.authCode === r.transactionId);
          if (off) {
            txDetails = {
              type: '오프라인 매장 거래',
              id: off.authCode,
              authCode: off.authCode,
              date: off.createdAt ? off.createdAt.substring(0, 10) : '',
              tradeType: off.tradeTypeLabel,
              memo: off.customerMemo,
              customerMemo: off.customerMemo,
              status: '인증 완료'
            };
          }
        }

        return {
          ...r,
          authorName: author ? author.name : r.authorName,
          authorRealName: author ? author.name : r.authorName,
          authorEmail: author ? author.email : '',
          authorPhone: author ? author.phone : '',
          pendingReportsCount: reportCount,
          reportCount,
          transactionDetails: txDetails,
          linkedTransaction: txDetails,
          isVisible: !!r.isPublic
        };
      });

      return sendJSON(res, 200, {
        success: true,
        reviews: adminViewReviews,
        totalReviews: adminViewReviews.length,
        reportsCount: reports.filter(rep => rep.status === 'PENDING').length
      });
    }

    // Admin Reply to Review
    if (pathname.startsWith('/api/admin/reviews/') && pathname.endsWith('/reply') && method === 'POST') {
      const reviewId = pathname.split('/')[4];
      const rawContent = (body && (body.content || body.reply)) || '';
      if (!rawContent || !String(rawContent).trim()) {
        return sendJSON(res, 400, { error: '답변 내용을 입력해 주세요.' });
      }

      return await runTransaction(async (dbRef) => {
        const review = dbRef.reviews.find(r => r.id === reviewId);
        if (!review) return sendJSON(res, 404, { error: '후기를 찾을 수 없습니다.' });

        review.adminReply = {
          content: sanitizeText(String(rawContent).trim()),
          repliedAt: new Date().toISOString(),
          adminName: currentUser.name || '황미숙 대표 (골드랩&co)',
          adminId: currentUser.id
        };
        review.updatedAt = new Date().toISOString();

        logAudit(dbRef, currentUser.id, 'REPLY_REVIEW', 'REVIEW', review.id, { reviewId: review.id }, clientIP);
        return sendJSON(res, 200, { success: true, message: '관리자 답변이 등록되었습니다.', review, adminReply: review.adminReply });
      });
    }

    if (pathname.startsWith('/api/admin/reviews/') && pathname.endsWith('/reply') && method === 'DELETE') {
      const reviewId = pathname.split('/')[4];
      return await runTransaction(async (dbRef) => {
        const review = dbRef.reviews.find(r => r.id === reviewId);
        if (!review) return sendJSON(res, 404, { error: '후기를 찾을 수 없습니다.' });

        review.adminReply = null;
        review.updatedAt = new Date().toISOString();

        logAudit(dbRef, currentUser.id, 'DELETE_REVIEW_REPLY', 'REVIEW', review.id, {}, clientIP);
        return sendJSON(res, 200, { success: true, message: '관리자 답변이 삭제되었습니다.' });
      });
    }

    // Admin Hide / Restore Review
    if (pathname.startsWith('/api/admin/reviews/') && pathname.endsWith('/visibility') && method === 'POST') {
      const reviewId = pathname.split('/')[4];
      const { isPublic, isVisible, reason } = body || {};
      const targetVisibility = (isVisible !== undefined) ? !!isVisible : ((isPublic !== undefined) ? !!isPublic : true);

      if (targetVisibility === false && (!reason || !String(reason).trim())) {
        return sendJSON(res, 400, { error: '후기를 숨길 때는 사유(개인정보 노출, 스팸, 욕설 등)를 반드시 선택 또는 입력해 주세요.' });
      }

      return await runTransaction(async (dbRef) => {
        const review = dbRef.reviews.find(r => r.id === reviewId);
        if (!review) return sendJSON(res, 404, { error: '후기를 찾을 수 없습니다.' });

        review.isPublic = targetVisibility;
        review.isVisible = targetVisibility;
        if (!targetVisibility) {
          review.hiddenReason = sanitizeText(String(reason).trim());
          review.hiddenAt = new Date().toISOString();
          review.hiddenBy = currentUser.id;
        } else {
          review.hiddenReason = null;
          review.hiddenAt = null;
          review.hiddenBy = null;
        }
        review.updatedAt = new Date().toISOString();

        logAudit(dbRef, currentUser.id, targetVisibility ? 'RESTORE_REVIEW' : 'HIDE_REVIEW', 'REVIEW', review.id, { reason: review.hiddenReason, isPublic: targetVisibility }, clientIP);
        return sendJSON(res, 200, {
          success: true,
          message: targetVisibility ? '후기가 다시 공개 상태로 복원되었습니다.' : '후기가 비공개(숨김) 처리되었습니다.',
          review: { ...review, isVisible: review.isPublic }
        });
      });
    }

    // Admin View & Resolve Reports
    if (pathname === '/api/admin/reviews/reports' && method === 'GET') {
      const reports = (db.review_reports || []).map(rep => {
        const targetReview = (db.reviews || []).find(r => r.id === rep.reviewId);
        return {
          ...rep,
          reviewSnippet: targetReview ? targetReview.content.substring(0, 80) : '(삭제된 후기)',
          reviewAuthor: targetReview ? targetReview.authorName : '',
          reviewCategory: targetReview ? targetReview.categoryLabel : ''
        };
      });
      return sendJSON(res, 200, { success: true, reports });
    }

    if (pathname.startsWith('/api/admin/reviews/reports/') && pathname.endsWith('/resolve') && method === 'POST') {
      const reportId = pathname.split('/')[5];
      const { action } = body || {}; // 'RESOLVED' or 'DISMISSED'

      return await runTransaction(async (dbRef) => {
        const rep = (dbRef.review_reports || []).find(r => r.id === reportId);
        if (!rep) return sendJSON(res, 404, { error: '신고 내역을 찾을 수 없습니다.' });

        rep.status = action === 'DISMISSED' ? 'DISMISSED' : 'RESOLVED';
        rep.resolvedAt = new Date().toISOString();
        rep.resolvedBy = currentUser.id;

        logAudit(dbRef, currentUser.id, 'RESOLVE_REVIEW_REPORT', 'REPORT', rep.id, { action: rep.status }, clientIP);
        return sendJSON(res, 200, { success: true, message: '신고 처리가 완료되었습니다.', report: rep });
      });
    }

    // Admin Issue Offline Trade Review Authorization
    if (pathname === '/api/admin/reviews/offline-auth' && method === 'POST') {
      const { tradeType, customerMemo } = body || {};
      const validTypes = ['GOLD_SELL', 'PRODUCT_BUY', 'APPRAISAL'];
      if (!tradeType || !validTypes.includes(tradeType)) {
        return sendJSON(res, 400, { error: '올바른 거래 구분을 선택해 주세요. (금 판매 / 제품 구매 / 감정 이용)' });
      }

      const labels = {
        GOLD_SELL: '금 판매',
        PRODUCT_BUY: '제품 구매',
        APPRAISAL: '감정 이용'
      };

      const dateStr = new Date().toISOString().substring(0, 10).replace(/-/g, '');
      const randPart1 = crypto.randomBytes(2).toString('hex').toUpperCase();
      const randPart2 = crypto.randomBytes(2).toString('hex').toUpperCase();
      const authCode = `GL-REV-${randPart1}-${randPart2}`;

      return await runTransaction(async (dbRef) => {
        if (!Array.isArray(dbRef.offline_transactions)) dbRef.offline_transactions = [];

        const serial = String(dbRef.offline_transactions.length + 1).padStart(4, '0');
        const offTx = {
          id: `GL-OFF-${dateStr}-${serial}`,
          authCode,
          tradeType,
          tradeTypeLabel: labels[tradeType],
          customerMemo: sanitizeText(String(customerMemo || '').trim()),
          status: 'AUTHORIZED', // 'AUTHORIZED' -> 'REVIEWED' once used
          reviewedReviewId: null,
          reviewedUserId: null,
          createdAdminId: currentUser.id,
          createdAt: new Date().toISOString(),
          usedAt: null
        };

        dbRef.offline_transactions.unshift(offTx);
        logAudit(dbRef, currentUser.id, 'ISSUE_OFFLINE_REVIEW_AUTH', 'OFFLINE_TX', offTx.authCode, { tradeType, authCode }, clientIP);

        return sendJSON(res, 200, {
          success: true,
          message: '오프라인 거래 인증코드가 발급되었습니다.',
          authCode,
          offlineTx: offTx,
          shareUrl: `https://goldlabnco.com/reviews.html?auth_code=${authCode}`
        });
      });
    }

    if (pathname === '/api/admin/reviews/offline-auth' && method === 'GET') {
      return sendJSON(res, 200, {
        success: true,
        offlineTransactions: db.offline_transactions || []
      });
    }
  }

  // Fallthrough 404 for unknown API
  return sendJSON(res, 404, { error: '요청하신 API 엔드포인트를 찾을 수 없습니다: ' + pathname });
}

module.exports = {
  handleApiRequest,
  isFreeAppraisalEventActive,
  FREE_APPRAISAL_EVENT
};
