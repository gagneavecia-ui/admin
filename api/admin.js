// ================================================================
// API ADMIN — ARVEXA School v4
// Auth Firebase + Firestore + FCM + Analytics fixed
// ================================================================

const WINDOW_MS = 60 * 1000;
const MAX_REQUESTS_PER_WINDOW = 60;
const requestLog = new Map();

const CLICK_ACTION_URL = 'https://admin-89.vercel.app/admin.html';
// ✅ v1.7 — BRANDING DES NOTIFICATIONS (choix propriétaire « Notif 4 ») :
// badge MONOCHROME blanc sur transparent (obligation Android) = atome
// variante 4 dans la barre d'état. AUCUNE grande icône (pas de champ
// `icon`) : la bannière n'affiche que le logo de l'app (lanceur, à gauche)
// + titre + message — retour propriétaire : « je ne veux pas que le logo
// de droite s'affiche, uniquement celui de l'application ».
const NOTIF_BADGE_URL = 'https://arvexaschool.vercel.app/notif-icon.png';

// Origines autorisées
const ALLOWED_ORIGINS = [
  'https://arvexaschool.vercel.app',
  'https://admin-89.vercel.app',
  'http://localhost:3000',
  'http://localhost:5000'
];

// Admins en dur (fallback si role Firestore manquant)
const ADMIN_EMAILS = ['gagneavecia@gmail.com'];

let adminServices = null;

// ────────────────────────────────────────────────────────────────
// INIT FIREBASE ADMIN
// ────────────────────────────────────────────────────────────────
function getAdminServices() {
  if (adminServices) return adminServices;

  const credentials = process.env.FIREBASE_ADMIN_CREDENTIALS;
  if (!credentials || !credentials.trim()) {
    const err = new Error('firebase_admin_not_configured');
    err.details = 'FIREBASE_ADMIN_CREDENTIALS is missing or empty.';
    throw err;
  }

  let serviceAccount;
  try {
    serviceAccount = JSON.parse(credentials);
  } catch (parseError) {
    const err = new Error('firebase_admin_invalid_json');
    err.details = 'Invalid JSON: ' + parseError.message;
    throw err;
  }

  if (!serviceAccount.project_id || !serviceAccount.private_key) {
    const err = new Error('firebase_admin_missing_credentials');
    err.details = 'Missing project_id or private_key.';
    throw err;
  }

  const admin = require('firebase-admin');
  if (!admin.apps.length) {
    try {
      admin.initializeApp({ credential: admin.credential.cert(serviceAccount) });
    } catch (initError) {
      const err = new Error('firebase_admin_init_failed');
      err.details = initError.message;
      throw err;
    }
  }

  adminServices = {
    auth: admin.auth(),
    db: admin.firestore(),
    FieldValue: admin.firestore.FieldValue,
    messaging: admin.messaging(),
    projectId: serviceAccount.project_id
  };

  console.log('[ADMIN] Firebase init OK:', serviceAccount.project_id);
  return adminServices;
}

// ────────────────────────────────────────────────────────────────
// HELPERS
// ────────────────────────────────────────────────────────────────
function clientIp(request) {
  return String(request.headers['x-forwarded-for'] || request.socket?.remoteAddress || 'unknown').split(',')[0].trim();
}

function rateLimited(ip) {
  const now = Date.now();
  const recent = (requestLog.get(ip) || []).filter((t) => now - t < WINDOW_MS);
  recent.push(now);
  requestLog.set(ip, recent);
  return recent.length > MAX_REQUESTS_PER_WINDOW;
}

function jsonError(response, status, error, extra = {}) {
  return response.status(status).json({ success: false, error, ...extra });
}

function applyCors(request, response) {
  const origin = request.headers.origin || '';
  if (ALLOWED_ORIGINS.includes(origin)) {
    response.setHeader('Access-Control-Allow-Origin', origin);
  }
  response.setHeader('Vary', 'Origin');
  response.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  response.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  response.setHeader('Access-Control-Max-Age', '86400');
}

async function verifyFirebaseToken(request) {
  const authorization = request.headers.authorization || '';
  const match = authorization.match(/^Bearer\s+(.+)$/i);
  if (!match) return null;
  try {
    const { auth } = getAdminServices();
    return await auth.verifyIdToken(match[1]);
  } catch (error) {
    console.error('[AUTH] verifyIdToken failed:', error.message);
    return null;
  }
}

async function requireAdmin(request) {
  const user = await verifyFirebaseToken(request);
  if (!user) throw { status: 401, message: 'Connexion requise.' };

  const { db } = getAdminServices();
  const userDoc = await db.collection('users').doc(user.uid).get();
  const data = userDoc.data();

  const isAdminByRole = data && data.role === 'admin';
  const isAdminByEmail = ADMIN_EMAILS.includes(user.email);

  if (!isAdminByRole && !isAdminByEmail) {
    throw {
      status: 403,
      message: 'Accès refusé. Réservé aux administrateurs.',
      details: `role check failed for ${user.email}`
    };
  }

  return { uid: user.uid, email: user.email, data: data || {} };
}

function isPremiumActive(u) {
  if (!u) return false;
  // ⚡ Compte propriétaire : premium « fixe » → jamais compté dans les stats
  if (isOwnerAdmin(u)) return false;
  const active = u.premium === true || u.isUnlocked === true || u.hasDeposited === true;
  if (!active) return false;
  const end = u.subscriptionEndDate?.toDate?.() ||
    (u.subscriptionEndDate?.seconds ? new Date(u.subscriptionEndDate.seconds * 1000) : null);
  return !end || end.getTime() > Date.now();
}

// ⚡ Propriétaire / admin : premium fixe offert — exclu du décompte Premium
// (signal propriétaire : « mon email reste toujours premium, dans le panneau
// premium on ne doit pas le compter — actuellement on a zéro »)
function isOwnerAdmin(u) {
  if (!u) return false;
  if (u.role === 'admin') return true;
  const email = String(u.email || '').toLowerCase();
  return ADMIN_EMAILS.some((e) => e.toLowerCase() === email);
}

/* ✅ v9.3 — DEMANDE EN ATTENTE (toutes formes) :
   · ancienne voie : subscriptionStatus === 'pending' (webhook SasPay) ;
   · voie manuelle (WhatsApp) : manualPaymentRequest.status === 'pending'
     — c'est elle que le site écrit quand l'élève appuie sur « Manuel ».
   La console doit voir LES DEUX, sinon les demandes manuelles disparaissent. */
function hasPendingRequest(u) {
  if (!u) return false;
  if (u.subscriptionStatus === 'pending') return true;
  const m = u.manualPaymentRequest;
  return !!(m && (m.status === 'pending' || !m.status));
}
/* Formule effective : la demande manuelle fait foi tant que le serveur
   n'a pas encore écrit les champs officiels (verrouillés côté client). */
function effectivePlan(u) {
  if (!u) return null;
  const m = u.manualPaymentRequest;
  if (m && (m.plan === 'annual' || m.plan === 'monthly') && hasPendingRequest(u)) return m.plan;
  return u.subscriptionPlan || (m && m.plan) || null;
}
function effectivePrice(u) {
  if (!u) return null;
  const m = u.manualPaymentRequest;
  if (m && m.price && hasPendingRequest(u)) return Number(m.price) || 0;
  return u.subscriptionPrice || (m && m.price) || null;
}

function toISO(v) {
  if (!v) return null;
  if (typeof v.toDate === 'function') return v.toDate().toISOString();
  if (v._seconds !== undefined) return new Date(v._seconds * 1000).toISOString();
  if (v.seconds !== undefined) return new Date(v.seconds * 1000).toISOString();
  if (typeof v === 'string') return v;
  if (v instanceof Date) return v.toISOString();
  return null;
}

function serializeUser(doc) {
  const data = doc.data() || {};
  return {
    uid: doc.id,
    id: doc.id,
    firstName: data.firstName || '',
    lastName: data.lastName || '',
    email: data.email || '',
    whatsapp: data.whatsapp || data.phone || data.subscriptionWhatsapp || null,
    phone: data.phone || null,
    establishment: data.establishment || '',
    classId: data.classId || '',
    profilePicture: data.profilePicture || null,
    premium: data.premium || false,
    isUnlocked: data.isUnlocked || false,
    hasDeposited: data.hasDeposited || false,
    subscriptionStatus: data.subscriptionStatus || 'none',
    subscriptionPlan: data.subscriptionPlan || null,
    subscriptionPrice: data.subscriptionPrice || null,
    subscriptionOriginalPrice: data.subscriptionOriginalPrice || null,
    subscriptionPromoCode: data.subscriptionPromoCode || null,
    subscriptionRequestId: data.subscriptionRequestId || null,
    subscriptionFullName: data.subscriptionFullName || null,
    subscriptionWhatsapp: data.subscriptionWhatsapp || null,
    subscriptionPaymentMethod: data.subscriptionPaymentMethod || null,
    subscriptionRequestDate: toISO(data.subscriptionRequestDate),
    subscriptionStartDate: toISO(data.subscriptionStartDate),
    subscriptionEndDate: toISO(data.subscriptionEndDate),
    subscriptionActivatedAt: toISO(data.subscriptionActivatedAt),
    subscriptionRejectedAt: toISO(data.subscriptionRejectedAt),
    /* ✅ v9.3 — DEMANDE MANUELLE (WhatsApp) : le site écrit la demande
       de l'élève dans `manualPaymentRequest` (champ libre, non verrouillé
       par les règles) — PAS dans subscriptionStatus. Sans ce champ dans
       la sérialisation, la console ne voyait JAMAIS les demandes
       manuelles (le filtre « en attente » cherchait subscriptionStatus). */
    manualPaymentRequest: data.manualPaymentRequest ? {
      plan: data.manualPaymentRequest.plan || null,
      planLabel: data.manualPaymentRequest.planLabel || null,
      price: Number(data.manualPaymentRequest.price) || 0,
      originalPrice: Number(data.manualPaymentRequest.originalPrice) || 0,
      requestId: data.manualPaymentRequest.requestId || null,
      fullName: data.manualPaymentRequest.fullName || null,
      whatsapp: data.manualPaymentRequest.whatsapp || null,
      paymentMethod: data.manualPaymentRequest.paymentMethod || null,
      status: data.manualPaymentRequest.status || 'pending',
      updatedAt: toISO(data.manualPaymentRequest.updatedAt)
    } : null,
    /* ✅ v9.4 — DEMANDE DE PACK (Marketplace, bouton « Manuel ») : le site
       écrit la demande de l'élève dans `manualPackRequest` (champ libre,
       non verrouillé par les règles). La console Marketplace la liste et
       l'active en un tap dès que le paiement WhatsApp est confirmé. */
    manualPackRequest: data.manualPackRequest ? {
      packId: data.manualPackRequest.packId || null,
      title: data.manualPackRequest.title || null,
      price: Number(data.manualPackRequest.price) || 0,
      requestId: data.manualPackRequest.requestId || null,
      status: data.manualPackRequest.status || 'pending',
      updatedAt: toISO(data.manualPackRequest.updatedAt)
    } : null,
    createdAt: toISO(data.createdAt),
    updatedAt: toISO(data.updatedAt),
    lastLogin: toISO(data.lastLogin),
    accountStatus: data.accountStatus || 'active',
    role: data.role || 'student',
    totalStudyTime: data.totalStudyTime || 0,
    hasFcmToken: Boolean(data.fcmToken || (Array.isArray(data.fcmTokens) && data.fcmTokens.length > 0))
  };
}

function getUserTokens(data) {
  const tokens = new Set();
  if (Array.isArray(data?.fcmTokens)) {
    data.fcmTokens.forEach((t) => { if (typeof t === 'string' && t.length > 20) tokens.add(t); });
  }
  if (typeof data?.fcmToken === 'string' && data.fcmToken.length > 20) {
    tokens.add(data.fcmToken);
  }
  return Array.from(tokens);
}

// ⚡ ANTI-DOUBLON DÉFINITIF (expertise Task 38-quater-ter) : un
// utilisateur = UN SEUL token push (le token COURANT, mis à jour à
// chaque ouverture d'app). Preuve forensique : un même appareil peut
// détenir 2 abonnements push VALABLES pour la même app (PWA installée
// + onglet navigateur = 2 conteneurs distincts) → envoyer à TOUS les
// tokens du doc faisait arriver 2 notifications identiques sur le
// MÊME écran, et le tag webpush ne peut pas les fusionner (ce sont
// des enregistrements SW différents). Les notifications in-app
// (sous-collection notifications) restent intactes sur tous les
// appareils ; seul le PUSH passe au token le plus récent.
function getPrimaryUserTokens(data) {
  const current = typeof data?.fcmToken === 'string' && data.fcmToken.length > 20
    ? data.fcmToken
    : null;
  if (current) return [current];
  // Repli : utilisateurs sans champ fcmToken (anciens documents)
  return getUserTokens(data);
}

// ────────────────────────────────────────────────────────────────
// FCM
// ────────────────────────────────────────────────────────────────
async function sendPushToUsers(tokens, { title, body, type, data = {} }) {
  if (!Array.isArray(tokens) || tokens.length === 0) {
    return { successCount: 0, failureCount: 0, invalidTokens: [] };
  }

  const { messaging } = getAdminServices();
  const invalidTokens = [];
  let successCount = 0;
  let failureCount = 0;
  const CHUNK_SIZE = 500;

  // ⚡ ANTI-DOUBLON — tag unique PAR ENVOI : tous les tokens d'un même
  // envoi partagent le même webpush.notification.tag → si un appareil
  // reçoit ce message via 2 tokens (2 comptes, ex: gagneavecia + compte
  // fantôme gagneaveca, ou 2 origines app élève + console), la 2e
  // notification REMPLACE silencieusement la 1ère au lieu de s'empiler.
  // Les messages DISTINCTS (appels suivants) ont des tags différents
  // et s'affichent normalement tous les deux.
  const batchTag = 'arvexa-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 7);

  for (let i = 0; i < tokens.length; i += CHUNK_SIZE) {
    const chunk = tokens.slice(i, i + CHUNK_SIZE);
    let response;
    try {
      response = await messaging.sendEachForMulticast({
        tokens: chunk,
        // ⚡ Payload `notification` : affichage natif fiable même navigateur
        // fermé (Android). Les SW ne ré-affichent PAS (garde anti-doublon
        // v4.22/v1.2) et le tag ci-dessous écrase les doublons multi-tokens.
        notification: {
          title: title,
          body: body
        },
        data: {
          title: title,
          body: body,
          click_action: 'notifications.html',
          type: type || 'info',
          ...data
        },
        webpush: {
          notification: {
            // ✅ v1.7 — badge mono seulement (atome variante 4), pas de grande icône
            badge: NOTIF_BADGE_URL,
            tag: batchTag
          },
          fcmOptions: { link: CLICK_ACTION_URL }
        }
      });
    } catch (error) {
      console.error('FCM send error:', error.message);
      failureCount += chunk.length;
      continue;
    }

    successCount += response.successCount;
    failureCount += response.failureCount;

    response.responses.forEach((res, idx) => {
      if (!res.success) {
        const code = res.error?.code || '';
        if (
          code === 'messaging/registration-token-not-registered' ||
          code === 'messaging/invalid-registration-token' ||
          code === 'messaging/invalid-argument'
        ) {
          invalidTokens.push(chunk[idx]);
        }
      }
    });
  }

  return { successCount, failureCount, invalidTokens };
}

// ⚡ Supprime de Firestore les tokens rejetés par FCM (NotRegistered etc.)
// ownerPairs : [{ token, uid }] — évite l'accumulation de tokens morts qui
// gonflait pushFailed et empêchait la remise des notifications.
async function removeInvalidTokens(ownerPairs, invalidTokens) {
  if (!Array.isArray(invalidTokens) || invalidTokens.length === 0) return;
  const { db, FieldValue } = getAdminServices();
  const invalidSet = new Set(invalidTokens);
  const byUid = new Map();
  (ownerPairs || []).forEach(({ token, uid }) => {
    if (!uid || !invalidSet.has(token)) return;
    if (!byUid.has(uid)) byUid.set(uid, new Set());
    byUid.get(uid).add(token);
  });
  for (const [uid, badSet] of byUid) {
    try {
      const userRef = db.collection('users').doc(uid);
      const snap = await userRef.get();
      if (!snap.exists) continue;
      const data = snap.data() || {};
      const all = new Set();
      if (Array.isArray(data.fcmTokens)) {
        data.fcmTokens.forEach((t) => { if (typeof t === 'string' && t.length > 20) all.add(t); });
      }
      if (typeof data.fcmToken === 'string' && data.fcmToken.length > 20) all.add(data.fcmToken);
      const remaining = [...all].filter((t) => !badSet.has(t));
      await userRef.update({
        fcmTokens: remaining.length > 0 ? remaining : FieldValue.delete(),
        fcmToken: remaining.length > 0 ? remaining[0] : FieldValue.delete()
      });
    } catch (e) {
      console.warn('[FCM] Nettoyage tokens échoué pour', uid, ':', e.message);
    }
  }
}

async function notifyAdmins({ title, body, type = 'info', data = {} }) {
  const { db } = getAdminServices();
  const usersSnap = await db.collection('users').get();

  const adminDocs = usersSnap.docs.filter((d) => {
    const u = d.data();
    return u.role === 'admin' || ADMIN_EMAILS.includes(u.email);
  });

  const pairs = [];
  adminDocs.forEach((docSnap) => {
    // ⚡ Token COURANT uniquement (anti-doublon multi-abonnements)
    getPrimaryUserTokens(docSnap.data()).forEach((t) => pairs.push({ token: t, uid: docSnap.id }));
  });

  const uniqueTokens = [...new Set(pairs.map((p) => p.token))];
  if (uniqueTokens.length === 0) {
    return { sent: 0, failed: 0 };
  }

  const result = await sendPushToUsers(uniqueTokens, { title, body, type, data });
  await removeInvalidTokens(pairs, result.invalidTokens);
  return { sent: result.successCount, failed: result.failureCount, invalidTokens: result.invalidTokens };
}

// ────────────────────────────────────────────────────────────────
// LOG ACTION
// ────────────────────────────────────────────────────────────────
async function logAction({ action, target = '', details = {}, adminEmail, adminUid }) {
  const { db, FieldValue } = getAdminServices();
  await db.collection('adminLogs').add({
    action,
    target,
    details,
    adminUid,
    adminEmail,
    timestamp: FieldValue.serverTimestamp()
  });
  return { ok: true };
}

// ────────────────────────────────────────────────────────────────
// DASHBOARD & STATS
// ────────────────────────────────────────────────────────────────
async function checkAdmin() {
  return { ok: true };
}

async function getDashboard() {
  const { db } = getAdminServices();
  const usersSnap = await db.collection('users').get();
  const users = usersSnap.docs.map(serializeUser);

  const totalUsers = users.length;
  // ⚡ Premium « fixe » du propriétaire exclu (comptage = élèves payants réels)
  const premiumUsers = users.filter((u) => isPremiumActive(u)).length;
  /* ✅ v9.3 — demandes en attente = webhook SasPay + DEMANDES MANUELLES
     (WhatsApp) — la voie manuelle était invisible avant v9.3. */
  const pendingRequests = users.filter((u) => hasPendingRequest(u));
  const pendingSubscriptions = pendingRequests.length;
  const blockedUsers = users.filter((u) => u.accountStatus === 'blocked').length;

  const oneWeekAgo = Date.now() - 7 * 24 * 60 * 60 * 1000;
  const newThisWeek = users.filter((u) => {
    const created = u.createdAt ? new Date(u.createdAt).getTime() : null;
    return created && created > oneWeekAgo;
  }).length;

  // ⚡ v1.9 — ENGAGEMENT 7 JOURS : une seule lecture analytics_daily par élève
  // (au lieu de 2 docs) → activeToday, active7d, inactive7d, topSubject.
  const today = new Date().toISOString().slice(0, 10);
  const d7 = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
  const students = users.filter((u) => !isOwnerAdmin(u));
  const chunks = [];
  for (let i = 0; i < students.length; i += 10) chunks.push(students.slice(i, i + 10));
  let activeToday = 0;
  let active7d = 0;
  let inactive7d = 0;
  let minutes7d = 0;
  const subjectCount7d = {};

  for (const chunk of chunks) {
    await Promise.all(chunk.map(async (u) => {
      try {
        /* ✅ v9.3 — GESTION DU QUOTA FIREBASE : la boucle lisaient AVANT
           TOUT L'HISTORIQUE analytics_daily de chaque élève (365+ docs/an
           × N élèves = plusieurs milliers de lectures à CHAQUE ouverture
           du tableau de bord). Fenêtre de 30 jours : couvre l'activité
           du jour + 7 jours + détection d'historique, pour ~1/10 du coût. */
        const d30Iso = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
        const dailySnap = await db.collection('users').doc(u.uid).collection('analytics_daily')
          .where('date', '>=', d30Iso)
          .get();
        let seenToday = false;
        let seen7d = false;
        let hasHistory = false;
        dailySnap.docs.forEach((docu) => {
          const data = docu.data() || {};
          const date = String(data.date || docu.id || '');
          if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return;
          hasHistory = true;
          if (date === today) seenToday = true;
          if (date >= d7) {
            seen7d = true;
            minutes7d += Math.round((Number(data.totalTime) || 0) / 60);
            const contents = { ...(data.contents || {}) };
            Object.entries(data).forEach(([k, v]) => {
              if (k.startsWith('contents.')) contents[k.replace('contents.', '')] = v;
            });
            Object.entries(contents).forEach(([k, v]) => {
              subjectCount7d[k] = (subjectCount7d[k] || 0) + Number(v || 0);
            });
          }
        });
        // repli : activité serveur du jour (sections / minutes d'étude)
        if (!seenToday) {
          try {
            const actDoc = await db.collection('users').doc(u.uid).collection('dailyActivity').doc(today).get();
            if (actDoc.exists) seenToday = true;
          } catch (e2) { /* best-effort */ }
        }
        if (seenToday) activeToday++;
        if (seen7d) active7d++;
        else if (hasHistory) inactive7d++; // avait de l'historique, plus rien depuis ≥ 7 j
      } catch (e) { /* best-effort */ }
    }));
  }

  const topSubjectEntry = Object.entries(subjectCount7d).sort((a, b) => b[1] - a[1])[0];
  const topSubject = topSubjectEntry ? topSubjectEntry[0].replace(/^subject_/, '') : null;

  /* ✅ v9.3 — badge Ambassadeurs : compte les candidatures en attente
     (une seule requête indexée, quelques lectures au plus). */
  let ambPendingCount = 0;
  try {
    const ambPendingSnap = await db.collection('ambassadorApplications')
      .where('status', '==', 'pending')
      .limit(10)
      .get();
    ambPendingCount = ambPendingSnap.size;
  } catch (e) { /* best-effort — collection peut être vide */ }

  return {
    stats: {
      totalUsers, premiumUsers, pendingSubscriptions, blockedUsers, newThisWeek,
      activeToday, active7d, inactive7d, minutes7d, topSubject
    },
    pendingRequests: pendingRequests.slice(0, 10),
    ambPendingCount
  };
}

async function getStats() {
  const { db } = getAdminServices();
  const usersSnap = await db.collection('users').get();
  const users = usersSnap.docs.map(serializeUser);

  const totalUsers = users.length;
  const premiumUsers = users.filter((u) => isPremiumActive(u)).length; // exclut le propriétaire (isPremiumActive)
  const blockedUsers = users.filter((u) => u.accountStatus === 'blocked').length;

  const oneWeekAgo = Date.now() - 7 * 24 * 60 * 60 * 1000;
  const newThisWeek = users.filter((u) => {
    const created = u.createdAt ? new Date(u.createdAt).getTime() : null;
    return created && created > oneWeekAgo;
  }).length;

  return { stats: { totalUsers, premiumUsers, newThisWeek, blockedUsers } };
}

// ────────────────────────────────────────────────────────────────
// ⚡ ANALYTICS — Lecture des agrégats (FIX: filtre côté serveur)
// ────────────────────────────────────────────────────────────────
async function getAnalytics({ startTs, endTs, filter = 'all', includeAdmin = false }) {
  const { db } = getAdminServices();

  const startDate = new Date(startTs || 0).toISOString().slice(0, 10);
  const endDate = new Date(endTs || Date.now()).toISOString().slice(0, 10);

  console.log(`[ANALYTICS] Période : ${startDate} → ${endDate} | filter=${filter} | includeAdmin=${includeAdmin}`);

  // 1) Récupérer tous les utilisateurs
  const usersSnap = await db.collection('users').get();
  let userDocs = usersSnap.docs;

  // ⚡ Exclure les admins (sauf si includeAdmin === true)
  if (!includeAdmin) {
    userDocs = userDocs.filter((d) => {
      const u = d.data();
      if (u.role === 'admin') return false;
      if (u.email && ADMIN_EMAILS.includes(u.email)) return false;
      return true;
    });
  }

  if (filter === 'premium') {
    userDocs = userDocs.filter((d) => isPremiumActive(d.data()));
  } else if (filter === 'free') {
    userDocs = userDocs.filter((d) => !isPremiumActive(d.data()));
  }

  console.log(`[ANALYTICS] ${userDocs.length} utilisateur(s) à analyser`);

  // 2) Structure d'agrégation
  const summary = {
    totalViews: 0,
    totalTime: 0,
    totalSessions: 0,
    totalSections: 0,
    totalStudyMin: 0,
    uniqueUsers: 0,
    avgTimePerUser: 0,
    mostActiveDay: null,
    mostActiveDayCount: null
  };

  const topPagesMap = {};
  const topFeaturesMap = {};
      const topContentsMap = {}; // matières préférées (contents.subject_*) — v1.9+v2.0
      const byDevice = { mobile: 0, tablet: 0, desktop: 0, unknown: 0 }; // ⚡ v2.0
  const byTimeOfDay = { matin: 0, apresmidi: 0, soir: 0, nuit: 0 };
  const byDayOfWeek = { lundi: 0, mardi: 0, mercredi: 0, jeudi: 0, vendredi: 0, samedi: 0, dimanche: 0 };
  const byDate = {};
  const topUsers = [];
  const inactive7 = [];
  const todayStr = new Date().toISOString().slice(0, 10);
  const d7Str = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);

  // 3) Parcourir les utilisateurs en chunks
  const chunkSize = 10;
  for (let i = 0; i < userDocs.length; i += chunkSize) {
    const chunk = userDocs.slice(i, i + chunkSize);

    const results = await Promise.all(
      chunk.map(async (userDoc) => {
        try {
          /* ✅ v9.3 — GESTION DU QUOTA : lecture fenêtrée sur la période
             demandée (au lieu de TOUT l'historique de chaque élève). Pour
             « Tout le temps » on garde la lecture complète (choix explicite). */
          let dailyQ = db.collection('users').doc(userDoc.id).collection('analytics_daily');
          if (startDate > '1971-01-01') dailyQ = dailyQ.where('date', '>=', startDate).where('date', '<=', endDate);
          const dailySnap = await dailyQ.get();

          const dailyDocs = dailySnap.docs
            .map((d) => d.data())
            .filter((daily) => {
              if (!daily.date) return false;
              const docDate = String(daily.date);
              return docDate >= startDate && docDate <= endDate;
            });

          // ⚡ dailyActivity — sections créées/étudiées + minutes d'étude (serveur, api/progress.js)
          // docId = date UTC « YYYY-MM-DD » → filtre par période
          let activityDocs = [];
          try {
            /* ✅ v9.3 — QUOTA : ids de docs = dates (ordre lexicographique
               = chronologique) → on ne lit que les 90 jours les plus
               récents, puis filtre sur la période côté serveur. */
            let actQ = db.collection('users').doc(userDoc.id).collection('dailyActivity');
            actQ = startDate > '1971-01-01'
              ? actQ.orderBy('__name__', 'desc').limit(90)
              : actQ;
            const actSnap = await actQ.get();
            activityDocs = actSnap.docs
              .map((d) => ({ date: d.id, ...d.data() }))
              .filter((a) => a.date >= startDate && a.date <= endDate);
          } catch (e2) { /* best-effort */ }

          return { userDoc, dailyDocs, activityDocs };
        } catch (e) {
          console.warn(`[ANALYTICS] Erreur lecture pour ${userDoc.id}:`, e.message);
          return { userDoc, dailyDocs: [], activityDocs: [] };
        }
      })
    );

    // ⚡ Agréger (corrigé pour gérer les champs plats ET les objets imbriqués)
    results.forEach(({ userDoc, dailyDocs, activityDocs }) => {
      const userData = userDoc.data();
      let userTime = 0;
      let userViews = 0;
      let userSessions = 0;
      let userSections = 0;
      let userStudyMin = 0;
        // ⚡ v1.9 — profil d'engagement par élève
        let userLastDate = null;
        let userDaysActive = 0;
        const userContents = {};
        // ⚡ v2.0 — données de fiche élève
        let userLastSeen = null;       // date (ISO) du dernier jour d'activité
        let userLastSeenTs = 0;        // timestamp lastSeenAt le plus récent
        const userPagesMap = {};
        const userFeaturesMap = {};
        const userContentsMap = {};
        const userByDate = {};   // ⚡ v2.0 — temps par jour (mini-courbe fiche élève)
        let userDevice = null;

      // ⚡ SECTIONS + MINUTES D'ÉTUDE (dailyActivity, écrit serveur — fiable)
      (activityDocs || []).forEach((a) => {
        userSections += Number(a.sectionsCreated) || 0;
        userStudyMin += Number(a.studyMinutes) || 0;
        // ⚡ v2.0 — dernier vu : dailyActivity compte aussi comme activité
        if (a.date && (!userLastSeen || a.date > userLastSeen)) userLastSeen = a.date;
        const la = a.lastAt;
        const laTs = la && typeof la.toDate === 'function' ? la.toDate().getTime()
          : (la && la._seconds ? la._seconds * 1000 : 0);
        if (laTs > userLastSeenTs) userLastSeenTs = laTs;
      });

      dailyDocs.forEach((daily) => {
        // ⚡ v2.0 — fiche élève : dernier vu + appareil
        if (daily.date && (!userLastSeen || daily.date > userLastSeen)) userLastSeen = daily.date;
        const lst = daily.lastSeenAt;
        const lstTs = lst && typeof lst.toDate === 'function' ? lst.toDate().getTime()
          : (lst && lst._seconds ? lst._seconds * 1000 : 0);
        if (lstTs > userLastSeenTs) userLastSeenTs = lstTs;
        if (daily.device) userDevice = daily.device;

        // ⚡ PAGES — lire les 2 formats
        const pages = { ...(daily.pages || {}) };
        Object.entries(daily).forEach(([key, value]) => {
          if (key.startsWith('pages.')) {
            pages[key.replace('pages.', '')] = value;
          }
        });
        Object.entries(pages).forEach(([path, count]) => {
          const p = String(path).replace(/_/g, '/');
          topPagesMap[p] = (topPagesMap[p] || 0) + Number(count || 0);
          userPagesMap[p] = (userPagesMap[p] || 0) + Number(count || 0);
          userViews += Number(count || 0);
        });

        // ⚡ FEATURES
        const features = { ...(daily.features || {}) };
        Object.entries(daily).forEach(([key, value]) => {
          if (key.startsWith('features.')) {
            features[key.replace('features.', '')] = value;
          }
        });
        Object.entries(features).forEach(([feature, count]) => {
          topFeaturesMap[feature] = (topFeaturesMap[feature] || 0) + Number(count || 0);
          userFeaturesMap[feature] = (userFeaturesMap[feature] || 0) + Number(count || 0);
        });


        // ⚡ TIME OF DAY
        const timeOfDay = { ...(daily.byTimeOfDay || {}) };
        Object.entries(daily).forEach(([key, value]) => {
          if (key.startsWith('byTimeOfDay.')) {
            timeOfDay[key.replace('byTimeOfDay.', '')] = value;
          }
        });
        Object.entries(timeOfDay).forEach(([k, v]) => {
          byTimeOfDay[k] = (byTimeOfDay[k] || 0) + Number(v || 0);
        });

        // ⚡ DAY OF WEEK
        const dayOfWeek = { ...(daily.byDayOfWeek || {}) };
        Object.entries(daily).forEach(([key, value]) => {
          if (key.startsWith('byDayOfWeek.')) {
            dayOfWeek[key.replace('byDayOfWeek.', '')] = value;
          }
        });
        Object.entries(dayOfWeek).forEach(([k, v]) => {
          byDayOfWeek[k] = (byDayOfWeek[k] || 0) + Number(v || 0);
        });

        // ⚡ CONTENTS (matières vues)
        const contents = { ...(daily.contents || {}) };
        Object.entries(daily).forEach(([key, value]) => {
          if (key.startsWith('contents.')) {
            contents[key.replace('contents.', '')] = value;
          }
        });
        Object.entries(contents).forEach(([k, v]) => {
          topContentsMap[k] = (topContentsMap[k] || 0) + Number(v || 0);
          userContents[k] = (userContents[k] || 0) + Number(v || 0);
          userContentsMap[k] = (userContentsMap[k] || 0) + Number(v || 0); // ⚡ v2.0
        });
        // ⚡ v2.0 — APPAREILS
        if (daily.device && byDevice[daily.device] !== undefined) {
          byDevice[daily.device]++;
        }

        // ⚡ PROFIL : dernière date active + appareil + jours actifs
        if (daily.date && (!userLastDate || String(daily.date) > userLastDate)) userLastDate = String(daily.date);
        if (daily.device) userDevice = daily.device;
        userDaysActive++;

        // ⚡ DATE
        if (daily.date) {
          byDate[daily.date] = (byDate[daily.date] || 0) + (Number(daily.totalTime) || 0);
          // ⚡ v2.0 — temps par jour de CET utilisateur
          userByDate[daily.date] = (userByDate[daily.date] || 0) + (Number(daily.totalTime) || 0);
        }

        // ⚡ TOTAL
        userTime += Number(daily.totalTime) || 0;
        userSessions += Number(daily.sessions) || 0;
      });

      if (userTime > 0 || userViews > 0 || userSections > 0 || userStudyMin > 0) {
        const topUserContent = Object.entries(userContents).sort((a, b) => b[1] - a[1])[0];
        // ⚡ v2.0 — favoris de l'élève (pour la fiche analytique)
        const topMap = (m, n, stripPrefix) => Object.entries(m)
          .sort((a, b) => b[1] - a[1]).slice(0, n)
          .map(([k, v]) => ({ key: stripPrefix ? String(k).replace(/^subject_/, '') : k, count: v }));
        topUsers.push({
          uid: userDoc.id,
          name: String(userData.fullName || '').trim()
            || `${userData.firstName || ''} ${userData.lastName || ''}`.trim()
            || 'Utilisateur',
          email: userData.email || '',
          totalTime: userTime,
          views: userViews,
          sessions: userSessions,
          sections: userSections,
          studyMin: userStudyMin,
          lastSeen: userLastDate,
          daysActive: userDaysActive,
          device: userDevice || null,
          topContent: topUserContent ? topUserContent[0].replace(/^subject_/, '') : null,
          lastSeenDaysAgo: userLastDate
            ? Math.max(0, Math.round((Date.now() - new Date(userLastDate + 'T12:00:00Z').getTime()) / 86400000))
            : null,
          // ⚡ v2.0
          lastSeenDate: userLastSeen,
          lastSeenAt: userLastSeenTs || null,
          isOwner: isOwnerAdmin(userData),
          topPages: topMap(userPagesMap, 6, true),
          topFeatures: topMap(userFeaturesMap, 6, false),
          topSubjects: topMap(userContentsMap, 6, true),
          byDate: userByDate
        });
        summary.totalTime += userTime;
        summary.totalViews += userViews;
        summary.totalSessions += userSessions;
        summary.totalSections += userSections;
        summary.totalStudyMin += userStudyMin;
        summary.uniqueUsers++;
      }
    });
  }

  // 4) Calculs finaux
  if (summary.uniqueUsers > 0) {
    summary.avgTimePerUser = Math.round(summary.totalTime / summary.uniqueUsers);
  }

  const topPages = Object.entries(topPagesMap)
    .map(([path, count]) => ({ path, count }))
    .sort((a, b) => b.count - a.count)
    .slice(0, 10);

  const topFeatures = Object.entries(topFeaturesMap)
    .map(([feature, count]) => ({ feature, count }))
    .sort((a, b) => b.count - a.count)
    .slice(0, 10);

  // ⚡ v2.0 — matières préférées globales
  const topContents = Object.entries(topContentsMap)
    .map(([key, count]) => ({ subject: String(key).replace(/^subject_/, ''), count }))
    .sort((a, b) => b.count - a.count)
    .slice(0, 10);

  // ⚡ v2.0 — le propriétaire dans les résultats ? (pour le filtre front)
  const ownerInResults = topUsers.some((u) => u.isOwner);

  topUsers.sort((a, b) => b.totalTime - a.totalTime);

  // ⚡ v1.9 — ÉLÈVES À RISQUE : avaient une activité, plus rien depuis ≥ 7 j.
  // Indicateurs de « pourquoi il a arrêté » : dernière activité, cadence,
  // durée moyenne/session, pages préférées, appareil.
  topUsers.forEach((u) => {
    if (u.lastSeenDaysAgo != null && u.lastSeenDaysAgo >= 7) {
      inactive7.push({
        uid: u.uid, name: u.name, email: u.email,
        lastSeen: u.lastSeen,
        days: u.lastSeenDaysAgo,
        totalTime: u.totalTime,
        views: u.views,
        sessions: u.sessions,
        avgSessionMin: u.sessions ? Math.round(u.totalTime / 60 / u.sessions) : 0,
        device: u.device,
        topContent: u.topContent
      });
    }
  });
  inactive7.sort((a, b) => b.days - a.days);

  const daysSorted = Object.entries(byDate).sort((a, b) => b[1] - a[1]);
  if (daysSorted.length > 0) {
    summary.mostActiveDay = daysSorted[0][0];
    summary.mostActiveDayCount = Math.round(daysSorted[0][1] / 60) + ' min';
  }

  console.log(`[ANALYTICS] Résultat : ${summary.totalViews} vues, ${summary.uniqueUsers} users, ${summary.totalTime}s`);

  return {
    success: true,
    summary,
    topPages,
    topFeatures,
    topContents,
    byDevice,      // ⚡ v2.0
    ownerInResults, // ⚡ v2.0 (le front affiche un rappel si true et filtre actif)
    byTimeOfDay,
    byDayOfWeek,
    byDate,
    topUsers: topUsers.slice(0, 30),
    allUsers: topUsers, // ⚡ v2.0 — complet pour les fiches élève + CSV
    inactive7: inactive7.slice(0, 20) // ⚡ v1.9
  };
}

// ────────────────────────────────────────────────────────────────
// ⚡ v1.9 — FICHE ENGAGEMENT COMPLÈTE D'UN ÉLÈVE (getUserDetail)
// Répond aux questions du propriétaire : pourquoi cet élève a arrêté,
// qu'est-ce qu'il utilisait le plus, quel appareil, quels résultats.
// ────────────────────────────────────────────────────────────────
async function getUserDetail({ uid }) {
  if (!uid || typeof uid !== 'string') throw { status: 400, message: 'uid requis.' };
  const { db } = getAdminServices();

  const [userDoc, dailySnap, activitySnap] = await Promise.all([
    db.collection('users').doc(uid).get(),
    db.collection('users').doc(uid).collection('analytics_daily').get(),
    db.collection('users').doc(uid).collection('dailyActivity').orderBy('date', 'desc').limit(60).get()
      .catch(() => null)
  ]);
  if (!userDoc.exists) throw { status: 404, message: 'Utilisateur introuvable.' };

  const userData = userDoc.data() || {};
  const u = serializeUser(userDoc);

  let totalTime = 0, sessions = 0, views = 0, resultsCount = 0;
  let lastSeen = null, firstSeen = null, device = null;
  const pagesMap = {}, featuresMap = {}, contentsMap = {}, byDate = {};
  const dailyDocs = dailySnap.docs.map((d) => ({ id: d.id, ...(d.data() || {}) }));

  dailyDocs.forEach((daily) => {
    const date = String(daily.date || daily.id || '');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return;
    totalTime += Number(daily.totalTime) || 0;
    sessions += Number(daily.sessions) || 0;
    resultsCount += Number(daily.resultsCount) || 0;
    if (daily.device) device = daily.device;
    if (!firstSeen || date < firstSeen) firstSeen = date;
    if (!lastSeen || date > lastSeen) lastSeen = date;
    byDate[date] = (byDate[date] || 0) + (Number(daily.totalTime) || 0);

    const pages = { ...(daily.pages || {}) };
    Object.entries(daily).forEach(([k, v]) => { if (k.startsWith('pages.')) pages[k.replace('pages.', '')] = v; });
    Object.entries(pages).forEach(([k, v]) => { pagesMap[k] = (pagesMap[k] || 0) + Number(v || 0); views += Number(v || 0); });

    const features = { ...(daily.features || {}) };
    Object.entries(daily).forEach(([k, v]) => { if (k.startsWith('features.')) features[k.replace('features.', '')] = v; });
    Object.entries(features).forEach(([k, v]) => { featuresMap[k] = (featuresMap[k] || 0) + Number(v || 0); });

    const contents = { ...(daily.contents || {}) };
    Object.entries(daily).forEach(([k, v]) => { if (k.startsWith('contents.')) contents[k.replace('contents.', '')] = v; });
    Object.entries(contents).forEach(([k, v]) => { contentsMap[k] = (contentsMap[k] || 0) + Number(v || 0); });
  });

  const toMap = (m, n, cleanKey) => Object.entries(m)
    .map(([k, v]) => ({ key: cleanKey ? String(k).replace(/^subject_/, '') : k, count: v }))
    .sort((a, b) => b.count - a.count).slice(0, n);

  // Activité serveur (sections + minutes d'étude)
  let sectionsCreated = 0, studyMinutes = 0, lastStudy = null;
  const activity = [];
  (activitySnap ? activitySnap.docs : []).forEach((d) => {
    const a = d.data() || {};
    sectionsCreated += Number(a.sectionsCreated) || 0;
    studyMinutes += Number(a.studyMinutes) || 0;
    const date = d.id;
    if (!lastStudy || date > lastStudy) lastStudy = date;
    activity.push({ date, sections: Number(a.sectionsCreated) || 0, minutes: Number(a.studyMinutes) || 0 });
  });

  // Derniers résultats (examen / révision) — sous-collections results
  const results = [];
  const recentDates = Object.keys(byDate).sort().reverse().slice(0, 6);
  for (const date of recentDates) {
    try {
      const rs = await db.collection('users').doc(uid).collection('analytics_daily').doc(date).collection('results').orderBy('createdAt', 'desc').limit(5).get();
      rs.docs.forEach((d) => {
        const r = d.data() || {};
        results.push({
          kind: r.kind || 'resultat',
          subject: r.subject || null,
          score: Number(r.score) || 0,
          total: Number(r.total) || 0,
          difficulty: r.difficulty || null,
          date
        });
      });
    } catch (e) { /* best-effort */ }
  }
  results.sort((a, b) => (a.date < b.date ? 1 : -1));

  const lastSeenDaysAgo = lastSeen
    ? Math.max(0, Math.round((Date.now() - new Date(lastSeen + 'T12:00:00Z').getTime()) / 86400000))
    : null;

  return {
    success: true,
    profile: u,
    engagement: {
      totalTime, sessions, views, resultsCount, daysActive: dailyDocs.length,
      firstSeen, lastSeen, lastSeenDaysAgo, device,
      avgSessionMin: sessions ? Math.round(totalTime / 60 / sessions) : 0,
      minutesTotal: Math.round(totalTime / 60)
    },
    study: { sectionsCreated, studyMinutes, lastStudy },
    topPages: toMap(pagesMap, 6),
    topFeatures: toMap(featuresMap, 6),
    topContents: toMap(contentsMap, 6, true),
    byDate,
    results: results.slice(0, 8),
    activity: activity.slice(0, 30)
  };
}

// ⚡ v2.0 — SANTÉ DU PIPELINE ANALYTICS
// Le propriétaire doit pouvoir vérifier D'UN COUP D'ŒIL que le suivi
// fonctionne : dernière donnée reçue (tracker client + API serveur),
// nombre d'élèves actifs par fenêtre, statut global + diagnostic.
// ────────────────────────────────────────────────────────────────
async function getAnalyticsHealth() {
  const { db } = getAdminServices();
  const usersSnap = await db.collection('users').get();
  const users = usersSnap.docs.map((d) => ({ id: d.id, data: d.data() }));

  const nowMs = Date.now();
  const DAY = 24 * 60 * 60 * 1000;
  const d1 = new Date(nowMs - 1 * DAY).toISOString().slice(0, 10);
  const d7 = new Date(nowMs - 7 * DAY).toISOString().slice(0, 10);
  const d30 = new Date(nowMs - 30 * DAY).toISOString().slice(0, 10);

  let lastClientWriteMs = 0;   // dernière écriture analytics_daily (tracker)
  let lastClientWriteBy = null;
  let lastServerWriteMs = 0;   // dernière écriture dailyActivity (API)
  let lastServerWriteBy = null;
  let active1 = 0, active7 = 0, active30 = 0;
  let trackedUsers = 0;        // users ayant AU MOINS un doc analytics

  const toTs = (v) => {
    if (!v) return 0;
    if (typeof v.toDate === 'function') return v.toDate().getTime();
    if (v._seconds !== undefined) return v._seconds * 1000;
    if (v.seconds !== undefined) return v.seconds * 1000;
    return 0;
  };

  const chunks = [];
  for (let i = 0; i < users.length; i += 10) chunks.push(users.slice(i, i + 10));

  for (const chunk of chunks) {
    await Promise.all(chunk.map(async ({ id, data }) => {
      try {
        const aSnap = await db.collection('users').doc(id).collection('analytics_daily').get();
        if (!aSnap.empty) trackedUsers++;
        aSnap.docs.forEach((d) => {
          const f = d.data();
          // dernier ts d'écriture client = champ lastSeenAt (l'id n'est qu'une date)
          const tsOnly = toTs(f.lastSeenAt);
          if (tsOnly > lastClientWriteMs) {
            lastClientWriteMs = tsOnly;
            lastClientWriteBy = String(data.fullName || data.email || id);
          }
          if (d.id >= d1) active1++;
          if (d.id >= d7) active7++;
          if (d.id >= d30) active30++;
        });
      } catch (e) { /* best-effort */ }
      try {
        const dSnap = await db.collection('users').doc(id).collection('dailyActivity').get();
        dSnap.docs.forEach((d) => {
          const ts = toTs(d.data().lastAt);
          if (ts > lastServerWriteMs) {
            lastServerWriteMs = ts;
            lastServerWriteBy = String(data.fullName || data.email || id);
          }
        });
      } catch (e) { /* best-effort */ }
    }));
  }

  const lastAnyMs = Math.max(lastClientWriteMs, lastServerWriteMs);
  const ageMin = lastAnyMs ? Math.round((nowMs - lastAnyMs) / 60000) : null;

  let status = 'dead';
  let message = 'Aucune donnée reçue — le suivi n’a jamais rien écrit.';
  if (ageMin !== null && ageMin <= 60 * 26) {
    status = 'ok';
    message = 'Le suivi fonctionne : des données sont bien reçues.';
  } else if (ageMin !== null) {
    status = 'warning';
    message = `Dernière donnée il y a ${Math.round(ageMin / 60 / 24)} jour(s) — personne ne s’est connecté depuis, ou le suivi est bloqué.`;
  }

  return {
    success: true,
    health: {
      status, message,
      ageMinutes: ageMin,
      lastClientWriteAt: lastClientWriteMs || null,
      lastClientWriteBy,
      lastServerWriteAt: lastServerWriteMs || null,
      lastServerWriteBy,
      activeToday: active1,   // docs datés d'aujourd'hui UTC ou hier (marge fuseau)
      active7,
      active30,
      trackedUsers,
      totalUsers: users.length,
      checkedAt: nowMs
    }
  };
}

// ────────────────────────────────────────────────────────────────
// ⚡ v2.0 — RÉTENTION / ABANDON
// « Pourquoi tel élève a arrêté d'utiliser le site ? » → pour CHAQUE
// élève : dernier accès, jours d'inactivité, temps cumulé, vues,
// sections, matière préférée, appareil, statut
// (actif / récent / à risque / perdu / jamais vu).
// ────────────────────────────────────────────────────────────────
async function getRetention() {
  const { db } = getAdminServices();
  const usersSnap = await db.collection('users').get();
  const users = usersSnap.docs;

  const nowMs = Date.now();
  const DAY = 24 * 60 * 60 * 1000;

  const toTs = (v) => {
    if (!v) return 0;
    if (typeof v.toDate === 'function') return v.toDate().getTime();
    if (v._seconds !== undefined) return v._seconds * 1000;
    if (v.seconds !== undefined) return v.seconds * 1000;
    return 0;
  };

  const buckets = { active1: 0, active7: 0, active30: 0, atRisk: 0, lost: 0, neverSeen: 0 };
  const rows = [];

  const chunks = [];
  for (let i = 0; i < users.length; i += 10) chunks.push(users.slice(i, i + 10));

  for (const chunk of chunks) {
    await Promise.all(chunk.map(async (userDoc) => {
      const u = userDoc.data();
      let lastDate = null;       // « YYYY-MM-DD » le plus récent (2 sources)
      let lastTs = 0;            // timestamp le plus récent
      let totalTime = 0, views = 0, sessions = 0, sections = 0, studyMin = 0;
      const contentsMap = {};
      let device = null;

      try {
        /* ✅ v9.3 — QUOTA : 90 jours les plus récents seulement
           (analytics_daily a un champ `date`; dailyActivity a des ids
           = dates, l'ordre __name__ desc = les plus récentes d'abord).
           Assez pour les statuts actif1/7/30/à risque, et pour la
           lecture des totaux récents ; les comptes « perdus » restent
           détectés via le doc le plus récent. */
        const aSnap = await db.collection('users').doc(userDoc.id).collection('analytics_daily')
          .orderBy('date', 'desc')
          .limit(90)
          .get();
        aSnap.docs.forEach((d) => {
          const f = d.data();
          if (!lastDate || d.id > lastDate) lastDate = d.id;
          lastTs = Math.max(lastTs, toTs(f.lastSeenAt));
          totalTime += Number(f.totalTime) || 0;
          sessions += Number(f.sessions) || 0;
          if (f.device) device = f.device;
          const pages = { ...(f.pages || {}) };
          Object.entries(f).forEach(([k, v]) => { if (k.startsWith('pages.')) pages[k.slice(6)] = v; });
          Object.values(pages).forEach((c) => { views += Number(c) || 0; });
          const contents = { ...(f.contents || {}) };
          Object.entries(f).forEach(([k, v]) => { if (k.startsWith('contents.')) contents[k.slice(9)] = v; });
          Object.entries(contents).forEach(([k, v]) => { contentsMap[k] = (contentsMap[k] || 0) + Number(v) || 0; });
        });
      } catch (e) { /* best-effort */ }

      try {
        /* ✅ v9.3 — QUOTA : ids = dates → 90 docs les plus récents. */
        const dSnap = await db.collection('users').doc(userDoc.id).collection('dailyActivity')
          .orderBy('__name__', 'desc')
          .limit(90)
          .get();
        dSnap.docs.forEach((d) => {
          const f = d.data();
          if (!lastDate || d.id > lastDate) lastDate = d.id;
          lastTs = Math.max(lastTs, toTs(f.lastAt));
          sections += Number(f.sectionsCreated) || 0;
          studyMin += Number(f.studyMinutes) || 0;
        });
      } catch (e) { /* best-effort */ }

      let daysSince = null;
      if (lastDate) {
        const last = new Date(lastDate + 'T00:00:00Z').getTime();
        daysSince = Math.max(0, Math.floor((nowMs - last) / DAY));
      } else if (lastTs) {
        daysSince = Math.max(0, Math.floor((nowMs - lastTs) / DAY));
      }

      let status = 'neverSeen';
      if (daysSince === null) status = 'neverSeen';
      else if (daysSince <= 1) status = 'active1';
      else if (daysSince <= 7) status = 'active7';
      else if (daysSince <= 30) status = 'active30';
      else if (daysSince <= 60) status = 'atRisk';
      else status = 'lost';
      buckets[status] = (buckets[status] || 0) + 1;

      const favSubject = Object.entries(contentsMap).sort((a, b) => b[1] - a[1])[0];

      rows.push({
        uid: userDoc.id,
        name: String(u.fullName || '').trim()
          || `${u.firstName || ''} ${u.lastName || ''}`.trim()
          || (u.email || 'Utilisateur'),
        email: u.email || '',
        isOwner: isOwnerAdmin(u),
        lastSeenDate: lastDate,
        lastSeenAt: lastTs || null,
        daysSince,
        status,
        totalTime,
        views,
        sessions,
        sections,
        studyMin,
        device,
        favSubject: favSubject ? String(favSubject[0]).replace(/^subject_/, '') : null
      });
    }));
  }

  // tri : inactifs les plus anciens en premier (ce sont eux qui intéressent)
  rows.sort((a, b) => {
    if (a.daysSince === null && b.daysSince === null) return 0;
    if (a.daysSince === null) return 1;
    if (b.daysSince === null) return -1;
    return b.daysSince - a.daysSince;
  });

  const seen = rows.filter((r) => r.status !== 'neverSeen').length;
  const retained7 = seen ? Math.round((buckets.active1 + buckets.active7) / seen * 100) : 0;
  const retained30 = seen ? Math.round((buckets.active1 + buckets.active7 + buckets.active30) / seen * 100) : 0;

  return {
    success: true,
    buckets,
    retained7,
    retained30,
    users: rows
  };
}

// ────────────────────────────────────────────────────────────────
// ACTIONS PUBLIQUES — Notifier les admins
// ────────────────────────────────────────────────────────────────
async function notifyNewSubscriptionRequest({ userUid, userName, plan, planLabel, price, requestId }) {
  const title = '💳 Nouvelle demande Premium';
  const body = `${userName || 'Un élève'} — ${planLabel || (plan === 'annual' ? 'Annuel' : 'Mensuel')} · ${Number(price || 0).toLocaleString('fr-FR')} FCFA`;

  const result = await notifyAdmins({
    title,
    body,
    type: 'warning',
    data: {
      kind: 'subscription_request',
      userUid: userUid || '',
      requestId: requestId || ''
    }
  });

  // ⚡ v1.4 — NOTIF IN-APP FIABLE : les règles Firestore interdisent
  // l'écriture client sur admin_notifications (allow write: false depuis
  // l'audit sécurité) → l'ancien addDoc d'abonnement.html échouait en
  // permission-denied et l'admin ne voyait plus AUCUNE notification.
  // Le SDK admin passe au-dessus des règles : doc créé ici.
  try {
    const { db, FieldValue } = getAdminServices();
    await db.collection('admin_notifications').add({
      kind: 'subscription_request',
      title,
      message: body,
      userUid: userUid || '',
      userName: userName || '',
      plan: plan || 'monthly',
      planLabel: planLabel || (plan === 'annual' ? 'Annuel' : 'Mensuel'),
      price: Number(price || 0),
      requestId: requestId || '',
      type: 'warning',
      read: false,
      createdAt: FieldValue.serverTimestamp()
    });
  } catch (docErr) {
    console.error('doc admin_notifications (subscription_request):', docErr.message);
  }

  return { ok: true, ...result };
}

async function notifyNewSignup({ uid, userName, userEmail, establishment }) {
  if (userEmail && ADMIN_EMAILS.includes(userEmail.toLowerCase())) {
    return { ok: true, skipped: true };
  }

  const title = '🎉 Nouvelle inscription';
  let body = userName || 'Nouvel élève';
  if (establishment) body += ' · ' + establishment;

  const result = await notifyAdmins({
    title,
    body,
    type: 'success',
    data: {
      kind: 'new_signup',
      userUid: uid || '',
      userEmail: userEmail || ''
    }
  });

  // ⚡ v1.4 — NOTIF IN-APP FIABLE (même cause que subscription_request :
  // écriture client devenue interdite par les règles → doc créé côté serveur).
  try {
    const { db, FieldValue } = getAdminServices();
    await db.collection('admin_notifications').add({
      kind: 'new_signup',
      title,
      message: body,
      userUid: uid || '',
      userEmail: userEmail || '',
      userName: userName || '',
      establishment: establishment || '',
      type: 'success',
      read: false,
      createdAt: FieldValue.serverTimestamp()
    });
  } catch (docErr) {
    console.error('doc admin_notifications (new_signup):', docErr.message);
  }

  return { ok: true, ...result };
}

// ────────────────────────────────────────────────────────────────
// UTILISATEURS
// ────────────────────────────────────────────────────────────────
async function getSubscriptions() {
  const { db } = getAdminServices();
  const snap = await db.collection('users').orderBy('createdAt', 'desc').limit(500).get();
  return { users: snap.docs.map(serializeUser) };
}

async function getUsers({ page = 0, pageSize = 100, sort = 'recent' }) {
  const { db } = getAdminServices();
  const snap = await db.collection('users').limit(500).get();
  let users = snap.docs.map(serializeUser);

  if (sort === 'name') {
    users.sort((a, b) => {
      const na = `${a.firstName} ${a.lastName}`.toLowerCase();
      const nb = `${b.firstName} ${b.lastName}`.toLowerCase();
      return na.localeCompare(nb);
    });
  } else if (sort === 'email') {
    users.sort((a, b) => (a.email || '').localeCompare(b.email || ''));
  } else {
    users.sort((a, b) => {
      const da = a.createdAt ? new Date(a.createdAt).getTime() : 0;
      const db_ = b.createdAt ? new Date(b.createdAt).getTime() : 0;
      return db_ - da;
    });
  }

  const start = page * pageSize;
  return { users: users.slice(start, start + pageSize), total: users.length };
}

/* ═══ ✅ v4.1 — COMMISSION AMBASSADEUR (activations manuelles) ═══
   La commission ne devait payer QUE sur les paiements SasPay automatiques
   (api/_activation.mjs côté site). Or tout se règle désormais par
   WhatsApp : quand le propriétaire valide un abonnement ici (mensuel ou
   annuel), l'ambassadeur qui a amené l'élève doit toucher SA commission.
   Modèle de la vidéo : 10 % sur le PREMIER abonnement du filleul,
   20 % dès les RENOUVELLEMENTS (referrals/{uid}.status = 'converted'). */
const ADMIN_REFERRAL_FIRST_RATE = 0.10;
const ADMIN_REFERRAL_RENEWAL_RATE = 0.20;

async function payReferralCommission(db, FieldValue, uid, amount, note) {
  try {
    if (!uid || !Number(amount)) return null;
    const userSnap = await db.collection('users').doc(String(uid)).get();
    const referredBy = userSnap.exists ? userSnap.data()?.referredBy : null;
    if (!referredBy || typeof referredBy !== 'string') return null;
    const ambSnap = await db.collection('ambassadors').where('code', '==', referredBy).limit(1).get();
    if (ambSnap.empty) return null;
    const ambDoc = ambSnap.docs[0];
    const referralRef = db.collection('referrals').doc(String(uid));
    const referralSnap = await referralRef.get().catch(() => null);
    const alreadyConverted = !!(referralSnap && referralSnap.exists && referralSnap.data()?.status === 'converted');
    const rate = alreadyConverted ? ADMIN_REFERRAL_RENEWAL_RATE : ADMIN_REFERRAL_FIRST_RATE;
    const commission = Math.round(Number(amount) * rate);
    if (!commission) return null;
    const batch = db.batch();
    if (referralSnap && referralSnap.exists) {
      batch.update(referralRef, {
        status: 'converted',
        convertedAt: FieldValue.serverTimestamp(),
        amountPaid: Number(amount),
        amountPaidTotal: FieldValue.increment(Number(amount)),
        commissionEarned: FieldValue.increment(commission),
        payments: FieldValue.increment(1),
        commissionRate: rate
      });
    }
    batch.update(ambDoc.ref, {
      'stats.converted': alreadyConverted ? FieldValue.increment(0) : FieldValue.increment(1),
      earnings: FieldValue.increment(commission),
      totalEarned: FieldValue.increment(commission),
      updatedAt: FieldValue.serverTimestamp()
    });
    await batch.commit();
    console.log('👑 Commission ambassadeur (activation console) :', uid, '→', referredBy,
      `(${alreadyConverted ? 'renouvellement 20 %' : 'premier 10 %'}) +${commission} F`, note || '');
    return { code: referredBy, commission, rate, renewal: alreadyConverted };
  } catch (e) {
    console.warn('👑 Commission ambassadeur (non bloquant) :', e.message);
    return null;
  }
}

async function approveSubscription({ uid }, adminCtx) {
  const { db, FieldValue } = getAdminServices();
  const userRef = db.collection('users').doc(uid);
  const userSnap = await userRef.get();
  if (!userSnap.exists) throw { status: 404, message: 'Utilisateur introuvable.' };

  const data = userSnap.data();
  /* ✅ v9.3 — FORMULE DE LA DEMANDE : pour une demande manuelle (WhatsApp),
     le plan vit dans manualPaymentRequest.plan — subscriptionPlan est un
     champ verrouillé par les règles que le client ne peut pas écrire.
     Avant : toute demande manuelle était activée en MENSUEL, même quand
     l'élève avait payé l'ANNUEL. */
  const manual = data.manualPaymentRequest || null;
  const plan = (manual && (manual.plan === 'annual' || manual.plan === 'monthly'))
    ? manual.plan
    : (data.subscriptionPlan === 'annual' ? 'annual' : 'monthly');
  const price = manual && manual.price ? Number(manual.price) : (Number(data.subscriptionPrice) || (plan === 'annual' ? 18000 : 3000));
  const method = (manual && manual.paymentMethod) || data.subscriptionPaymentMethod || 'manuel';

  const now = new Date();
  const endDate = new Date(now);
  if (plan === 'annual') endDate.setFullYear(endDate.getFullYear() + 1);
  else endDate.setMonth(endDate.getMonth() + 1);

  await userRef.update({
    premium: true,
    isUnlocked: true,
    hasDeposited: true,
    subscriptionStatus: 'active',
    subscriptionPlan: plan,
    subscriptionPrice: price,
    subscriptionPaymentMethod: method,
    subscriptionStartDate: FieldValue.serverTimestamp(),
    subscriptionActivatedAt: FieldValue.serverTimestamp(),
    subscriptionEndDate: endDate,
    subscriptionActivatedBy: adminCtx?.email || 'admin',
    /* ✅ v9.3 — la demande manuelle passe à « approved » : sans ça, l'élève
       restait collé à l'écran « en attente » (le site lit ce champ) et la
       demande restait éternellement dans la file de la console. */
    ...(manual ? {
      'manualPaymentRequest.status': 'approved',
      'manualPaymentRequest.approvedAt': new Date().toISOString(),
      'manualPaymentRequest.approvedBy': adminCtx?.email || 'admin'
    } : {}),
    updatedAt: FieldValue.serverTimestamp()
  });

  /* ✅ v9.3 — TRAÇABILITÉ FINANCIÈRE : chaque activation manuelle est
     archivée dans `purchases` (le tableau des finances suit le revenu
     réel, plus besoin de saisir l'achat à la main). */
  try {
    await db.collection('purchases').add({
      uid,
      email: data.email || '',
      fullName: [data.firstName, data.lastName].filter(Boolean).join(' ') || data.email || uid,
      plan,
      planLabel: plan === 'annual' ? 'Annuel' : 'Mensuel',
      method,
      methodLabel: PAYMENT_METHOD_LABELS[method] || method,
      amount: price,
      reference: (manual && manual.requestId) || '',
      note: manual ? 'Demande manuelle (WhatsApp) validée' : 'Activation manuelle (console)',
      source: manual ? 'request' : 'admin',
      activatedBy: adminCtx?.email || 'admin',
      createdAt: FieldValue.serverTimestamp()
    });
  } catch (e) { /* best-effort — ne bloque jamais l'activation */ }

  /* ✅ v4.1 — commission de l'ambassadeur qui a amené cet élève
     (10 % premier abonnement / 20 % renouvellements), mensuel COMME annuel. */
  await payReferralCommission(db, FieldValue, uid, price, 'abonnement activé (console)');

  const notifTitle = '🎉 Premium activé !';
  const notifBody = `Ton abonnement ${plan === 'annual' ? 'annuel' : 'mensuel'} a été activé.`;

  await db.collection('users').doc(uid).collection('notifications').add({
    title: notifTitle,
    body: notifBody,
    type: 'success',
    read: false,
    createdAt: FieldValue.serverTimestamp()
  });

  let pushSent = 0;
  let pushFailed = 0;
  const tokens = getPrimaryUserTokens(data); // ⚡ token courant (anti-doublon)
  if (tokens.length > 0) {
    try {
      const pushResult = await sendPushToUsers(tokens, {
        title: notifTitle,
        body: notifBody,
        type: 'success'
      });
      pushSent = pushResult.successCount;
      pushFailed = pushResult.failureCount;

      if (pushResult.invalidTokens.length > 0) {
        const invalidSet = new Set(pushResult.invalidTokens);
        const remaining = tokens.filter((t) => !invalidSet.has(t));
        await userRef.update({
          fcmTokens: remaining.length > 0 ? remaining : FieldValue.delete(),
          fcmToken: remaining[0] || FieldValue.delete()
        }).catch(() => {});
      }
    } catch (error) {
      pushFailed = tokens.length;
    }
  }

  await logAction({
    action: 'Activation Premium',
    target: data.email || uid,
    details: { plan, price: data.subscriptionPrice || null },
    adminEmail: adminCtx?.email,
    adminUid: adminCtx?.uid
  });

  return { ok: true, pushSent, pushFailed };
}

async function rejectSubscription({ uid }, adminCtx) {
  const { db, FieldValue } = getAdminServices();
  const userRef = db.collection('users').doc(uid);
  const userSnap = await userRef.get();
  if (!userSnap.exists) throw { status: 404, message: 'Utilisateur introuvable.' };

  const data = userSnap.data();

  await userRef.update({
    subscriptionStatus: 'rejected',
    subscriptionRejectedAt: FieldValue.serverTimestamp(),
    subscriptionRejectedBy: adminCtx?.email || 'admin',
    /* ✅ v9.3 — CRITIQUE : la demande manuelle doit passer à « rejected ».
       Sans ça, le site (qui lit manualPaymentRequest.status) affichait
       « en attente » POUR TOUJOURS après un refus — l'élève était coincé
       sur l'écran d'attente, sans pouvoir re-demander. */
    ...(data.manualPaymentRequest ? {
      'manualPaymentRequest.status': 'rejected',
      'manualPaymentRequest.rejectedAt': new Date().toISOString(),
      'manualPaymentRequest.rejectedBy': adminCtx?.email || 'admin'
    } : {}),
    updatedAt: FieldValue.serverTimestamp()
  });

  await db.collection('users').doc(uid).collection('notifications').add({
    title: '❌ Demande refusée',
    body: "Ta demande d'abonnement n'a pas pu être validée.",
    type: 'error',
    read: false,
    createdAt: FieldValue.serverTimestamp()
  });

  await logAction({
    action: 'Refus abonnement',
    target: data.email || uid,
    adminEmail: adminCtx?.email,
    adminUid: adminCtx?.uid
  });

  return { ok: true };
}

async function giftPremium({ uid, months = 1 }, adminCtx) {
  const { db, FieldValue } = getAdminServices();
  const userRef = db.collection('users').doc(uid);
  const userSnap = await userRef.get();
  if (!userSnap.exists) throw { status: 404, message: 'Utilisateur introuvable.' };

  const data = userSnap.data();
  const start = new Date();
  const end = new Date(start.getTime() + months * 30 * 24 * 60 * 60 * 1000);

  await userRef.update({
    premium: true,
    isUnlocked: true,
    hasDeposited: true,
    subscriptionStatus: 'active',
    subscriptionStartDate: start,
    subscriptionEndDate: end,
    subscriptionActivatedAt: FieldValue.serverTimestamp(),
    subscriptionActivatedBy: (adminCtx?.email || 'admin') + ' (cadeau)',
    updatedAt: FieldValue.serverTimestamp()
  });

  await db.collection('users').doc(uid).collection('notifications').add({
    title: '🎁 Premium offert !',
    body: `Un administrateur t'a offert ${months} mois de Premium.`,
    type: 'success',
    read: false,
    createdAt: FieldValue.serverTimestamp()
  });

  const tokens = getPrimaryUserTokens(data); // ⚡ token courant (anti-doublon)
  if (tokens.length > 0) {
    try {
      const giftPush = await sendPushToUsers(tokens, {
        title: '🎁 Premium offert !',
        body: `Un administrateur t'a offert ${months} mois de Premium.`,
        type: 'success'
      });
      await removeInvalidTokens(tokens.map((t) => ({ token: t, uid })), giftPush.invalidTokens);
    } catch (e) {}
  }

  await logAction({
    action: 'Premium offert',
    target: data.email || uid,
    details: { months },
    adminEmail: adminCtx?.email,
    adminUid: adminCtx?.uid
  });

  return { ok: true };
}

async function revokePremium({ uid }, adminCtx) {
  const { db, FieldValue } = getAdminServices();
  const userRef = db.collection('users').doc(uid);
  const userSnap = await userRef.get();
  if (!userSnap.exists) throw { status: 404, message: 'Utilisateur introuvable.' };

  const data = userSnap.data();

  await userRef.update({
    premium: false,
    isUnlocked: false,
    hasDeposited: false,
    subscriptionStatus: 'expired',
    updatedAt: FieldValue.serverTimestamp()
  });

  await logAction({
    action: 'Révocation Premium',
    target: data.email || uid,
    adminEmail: adminCtx?.email,
    adminUid: adminCtx?.uid
  });

  return { ok: true };
}

async function toggleBlockUser({ uid }, adminCtx) {
  const { db, FieldValue } = getAdminServices();
  const userRef = db.collection('users').doc(uid);
  const userSnap = await userRef.get();
  if (!userSnap.exists) throw { status: 404, message: 'Utilisateur introuvable.' };

  const data = userSnap.data();
  if (data.role === 'admin') throw { status: 403, message: 'Impossible de bloquer un admin.' };

  const isBlocked = data.accountStatus === 'blocked';
  await userRef.update({
    accountStatus: isBlocked ? 'active' : 'blocked',
    updatedAt: FieldValue.serverTimestamp()
  });

  await logAction({
    action: isBlocked ? 'Déblocage compte' : 'Blocage compte',
    target: data.email || uid,
    adminEmail: adminCtx?.email,
    adminUid: adminCtx?.uid
  });

  return { ok: true, blocked: !isBlocked };
}

async function promoteUser({ uid }, adminCtx) {
  const { db, FieldValue } = getAdminServices();
  const userRef = db.collection('users').doc(uid);
  const userSnap = await userRef.get();
  if (!userSnap.exists) throw { status: 404, message: 'Utilisateur introuvable.' };

  await userRef.update({ role: 'admin', updatedAt: FieldValue.serverTimestamp() });

  await logAction({
    action: 'Promotion admin',
    target: userSnap.data().email || uid,
    adminEmail: adminCtx?.email,
    adminUid: adminCtx?.uid
  });

  return { ok: true };
}

async function demoteUser({ uid }, adminCtx) {
  const { db, FieldValue } = getAdminServices();
  const userRef = db.collection('users').doc(uid);
  const userSnap = await userRef.get();
  if (!userSnap.exists) throw { status: 404, message: 'Utilisateur introuvable.' };

  await userRef.update({ role: 'student', updatedAt: FieldValue.serverTimestamp() });

  await logAction({
    action: 'Retrait admin',
    target: userSnap.data().email || uid,
    adminEmail: adminCtx?.email,
    adminUid: adminCtx?.uid
  });

  return { ok: true };
}

async function deleteUser({ uid }, adminCtx) {
  const { db, auth } = getAdminServices();
  const userRef = db.collection('users').doc(uid);
  const userSnap = await userRef.get();
  if (!userSnap.exists) throw { status: 404, message: 'Utilisateur introuvable.' };

  const data = userSnap.data();
  if (data.role === 'admin') throw { status: 403, message: 'Impossible de supprimer un admin.' };

  const email = data.email || uid;
  await userRef.delete();
  try { await auth.deleteUser(uid); } catch (e) {}

  await logAction({
    action: 'Suppression profil',
    target: email,
    adminEmail: adminCtx?.email,
    adminUid: adminCtx?.uid
  });

  return { ok: true };
}

// ────────────────────────────────────────────────────────────────
// NOTIFICATIONS
// ────────────────────────────────────────────────────────────────
async function sendNotification({ target, email, title, message, type }, adminCtx) {
  const { db, FieldValue } = getAdminServices();

  if (!title || !message) throw { status: 400, message: 'Titre et message requis.' };
  if (title.length > 120) throw { status: 400, message: 'Titre trop long.' };
  if (message.length > 1000) throw { status: 400, message: 'Message trop long.' };

  let usersSnap;
  if (target === 'specific') {
    if (!email) throw { status: 400, message: 'Email requis.' };
    usersSnap = await db.collection('users')
      .where('email', '==', String(email).toLowerCase().trim())
      .limit(1)
      .get();
    if (usersSnap.empty) throw { status: 404, message: 'Utilisateur introuvable.' };
  } else {
    usersSnap = await db.collection('users').get();
  }

  let docs = usersSnap.docs;
  if (target === 'free') docs = docs.filter((d) => !isPremiumActive(d.data()));
  if (target === 'premium') docs = docs.filter((d) => isPremiumActive(d.data()));

  if (docs.length === 0) return { ok: true, count: 0, pushSent: 0, pushFailed: 0 };

  const now = FieldValue.serverTimestamp();
  const tokens = [];
  let count = 0;

  for (let i = 0; i < docs.length; i += 400) {
    const batch = db.batch();
    docs.slice(i, i + 400).forEach((doc) => {
      const notifRef = db.collection('users').doc(doc.id).collection('notifications').doc();
      batch.set(notifRef, {
        title,
        body: message,
        type: type || 'info',
        read: false,
        createdAt: now
      });
      // ⚡ Token COURANT uniquement (anti-doublon multi-abonnements)
      getPrimaryUserTokens(doc.data()).forEach((t) => tokens.push({ token: t, uid: doc.id }));
      count++;
    });
    await batch.commit();
  }

  let pushSent = 0;
  let pushFailed = 0;

  if (tokens.length > 0) {
    const uniqueTokens = [...new Set(tokens.map((t) => t.token))];
    const pushResult = await sendPushToUsers(uniqueTokens, { title, body: message, type });
    pushSent = pushResult.successCount;
    pushFailed = pushResult.failureCount;
    await removeInvalidTokens(tokens, pushResult.invalidTokens);
  }

  await db.collection('admin_notifications').add({
    kind: 'admin_broadcast',
    title,
    message,
    type: type || 'info',
    target,
    targetLabel: target === 'specific' ? email : target,
    count,
    pushSent,
    pushFailed,
    sentBy: adminCtx?.email || 'admin',
    createdAt: now
  });

  await logAction({
    action: 'Notification envoyée',
    target: target === 'specific' ? email : target,
    details: { title, count, pushSent, pushFailed },
    adminEmail: adminCtx?.email,
    adminUid: adminCtx?.uid
  });

  return { ok: true, count, pushSent, pushFailed };
}

async function getNotificationHistory() {
  const { db } = getAdminServices();
  const snap = await db.collection('admin_notifications')
    .orderBy('createdAt', 'desc')
    .limit(30)
    .get();
  return {
    history: snap.docs.map((d) => {
      const data = d.data();
      return { id: d.id, ...data, createdAt: toISO(data.createdAt) };
    })
  };
}

// ────────────────────────────────────────────────────────────────
// AVIS / LOGS / PROMOS / BANNED / MAINTENANCE
// ────────────────────────────────────────────────────────────────
async function getAvis() {
  const { db } = getAdminServices();
  const snap = await db.collection('avis')
    .orderBy('createdAt', 'desc')
    .limit(100)
    .get();
  return {
    avis: snap.docs.map((d) => {
      const data = d.data();
      return { id: d.id, ...data, createdAt: toISO(data.createdAt) };
    })
  };
}

async function getLogs({ limit: lim = 60 } = {}) {
  const { db } = getAdminServices();
  const snap = await db.collection('adminLogs')
    .orderBy('timestamp', 'desc')
    .limit(Math.min(lim, 100))
    .get();
  return {
    logs: snap.docs.map((d) => {
      const data = d.data();
      return {
        id: d.id,
        ...data,
        timestamp: toISO(data.timestamp),
        createdAt: toISO(data.createdAt)
      };
    })
  };
}

async function getPromos() {
  const { db } = getAdminServices();
  const snap = await db.collection('promoCodes').get();
  return { promos: snap.docs.map((d) => ({ id: d.id, ...d.data() })) };
}

async function createPromo({ code, discount }, adminCtx) {
  const { db, FieldValue } = getAdminServices();
  if (!code || typeof code !== 'string' || code.length < 3) {
    throw { status: 400, message: 'Code invalide (3 caractères min).' };
  }
  if (!discount || discount < 1 || discount > 100) {
    throw { status: 400, message: 'Réduction invalide (1-100).' };
  }

  const codeUpper = code.toUpperCase().trim();
  const ref = db.collection('promoCodes').doc(codeUpper);
  const existing = await ref.get();
  if (existing.exists) throw { status: 409, message: 'Ce code existe déjà.' };

  await ref.set({
    code: codeUpper,
    discount: Number(discount),
    uses: 0,
    createdAt: FieldValue.serverTimestamp(),
    createdBy: adminCtx?.email || 'admin'
  });

  await logAction({
    action: 'Création code promo',
    target: codeUpper,
    details: { discount },
    adminEmail: adminCtx?.email,
    adminUid: adminCtx?.uid
  });

  return { ok: true };
}

async function deletePromo({ id }, adminCtx) {
  const { db } = getAdminServices();
  await db.collection('promoCodes').doc(id).delete();

  await logAction({
    action: 'Suppression code promo',
    target: id,
    adminEmail: adminCtx?.email,
    adminUid: adminCtx?.uid
  });

  return { ok: true };
}

async function getBanned() {
  const { db } = getAdminServices();
  const snap = await db.collection('groups').doc('general').collection('banned').get();
  return {
    banned: snap.docs.map((d) => {
      const data = d.data();
      return { id: d.id, ...data, bannedAt: toISO(data.bannedAt) };
    })
  };
}

async function unbanUser({ uid }, adminCtx) {
  const { db } = getAdminServices();
  await db.collection('groups').doc('general').collection('banned').doc(uid).delete();

  await logAction({
    action: 'Débannissement',
    target: uid,
    adminEmail: adminCtx?.email,
    adminUid: adminCtx?.uid
  });

  return { ok: true };
}

async function toggleMaintenance({ enabled }, adminCtx) {
  const { db, FieldValue } = getAdminServices();
  await db.collection('config').doc('maintenance').set({
    enabled: Boolean(enabled),
    updatedAt: FieldValue.serverTimestamp(),
    updatedBy: adminCtx?.email || 'admin'
  }, { merge: true });

  await logAction({
    action: enabled ? 'Activation maintenance' : 'Désactivation maintenance',
    adminEmail: adminCtx?.email,
    adminUid: adminCtx?.uid
  });

  return { ok: true, enabled: Boolean(enabled) };
    }

// ────────────────────────────────────────────────────────────────
// CODES DE RÉINITIALISATION (filet de sécurité 100 % fiable)
// Chaque demande d'un élève apparaît ici avec le code en clair + son
// numéro WhatsApp → le propriétaire transmet le code en 1 clic si
// l'email n'arrive pas (spam, boîte pleine, faute de frappe…).
// Les documents password_resets ne sont lisibles QUE par le SDK Admin.
// ────────────────────────────────────────────────────────────────
async function getPasswordResets() {
  const { db } = getAdminServices();
  const snap = await db.collection('password_resets')
    .orderBy('createdAt', 'desc')
    .limit(20)
    .get();

  const now = Date.now();
  const requests = [];
  for (const doc of snap.docs) {
    const v = doc.data() || {};
    const expiresMs = v.expiresAt ? new Date(v.expiresAt).getTime() : 0;

    // Jointure : identité + WhatsApp de l'élève (users/{uid}.email == email)
    let whatsapp = null, firstName = '', lastName = '';
    try {
      const uSnap = await db.collection('users').where('email', '==', doc.id).limit(1).get();
      if (!uSnap.empty) {
        const u = uSnap.docs[0].data() || {};
        whatsapp = u.whatsapp || u.phone || u.subscriptionWhatsapp || null;
        firstName = u.firstName || '';
        lastName = u.lastName || '';
      }
    } catch (_) { /* jointure best-effort */ }

    requests.push({
      email: doc.id,
      code: v.code || null,
      firstName, lastName, whatsapp,
      createdAt: toISO(v.createdAt),
      expiresAt: toISO(v.expiresAt),
      secondsLeft: expiresMs ? Math.max(0, Math.round((expiresMs - now) / 1000)) : 0,
      expired: expiresMs ? expiresMs < now : true,
      attempts: Number(v.attempts) || 0
    });
  }

  return { success: true, requests, fetchedAt: new Date().toISOString() };
}

// HANDLER PRINCIPAL
// ────────────────────────────────────────────────────────────────

/* ══════════════════════════════════════════════════════════════════════
   v3.0 — ACHATS MANUELS : le propriétaire enregistre un paiement reçu
   hors plateforme (Wave / Mynita / Amanata / espèces) et active Premium
   immédiatement. Écrit un document dans la collection `purchases`
   (historique financier) et reproduit EXACTEMENT l'activation d'un
   abonnement approuvé (mêmes champs, même notification, même push).
   ══════════════════════════════════════════════════════════════════════ */

const PAYMENT_METHOD_LABELS = {
  mynita: 'Mynita',
  wave: 'Wave',
  amanata: 'Amanata',
  cash: 'Espèces',
  other: 'Autre'
};

async function resolveUserByEmailOrUid({ uid, email }) {
  const { db } = getAdminServices();
  if (uid) {
    const snap = await db.collection('users').doc(uid).get();
    if (!snap.exists) throw { status: 404, message: 'Utilisateur introuvable (uid).' };
    return { docRef: snap.ref, data: snap.data() };
  }
  const cleanEmail = String(email || '').trim().toLowerCase();
  if (!cleanEmail || !cleanEmail.includes('@')) {
    throw { status: 400, message: 'Email invalide — fournis l\'email ou l\'uid de l\'élève.' };
  }
  const q = await db.collection('users').where('email', '==', cleanEmail).limit(1).get();
  if (q.empty) throw { status: 404, message: 'Aucun compte ARVEXA avec cet email : ' + cleanEmail };
  const d = q.docs[0];
  return { docRef: d.ref, data: d.data() };
}

async function createManualPurchase(body, adminCtx) {
  const { db, FieldValue } = getAdminServices();
  const { plan = 'monthly', method = 'other', amount = 0, reference = '', note = '' } = body;

  const { docRef, data } = await resolveUserByEmailOrUid(body);
  const uid = docRef.id;

  const cleanPlan = plan === 'annual' ? 'annual' : 'monthly';
  const cleanAmount = Math.max(0, Math.round(Number(amount) || 0));
  const methodLabel = PAYMENT_METHOD_LABELS[method] || PAYMENT_METHOD_LABELS.other;

  const now = new Date();
  const endDate = new Date(now);
  if (cleanPlan === 'annual') endDate.setFullYear(endDate.getFullYear() + 1);
  else endDate.setMonth(endDate.getMonth() + 1);

  await docRef.update({
    premium: true,
    isUnlocked: true,
    hasDeposited: true,
    subscriptionStatus: 'active',
    subscriptionPlan: cleanPlan,
    subscriptionPrice: cleanAmount,
    subscriptionPaymentMethod: methodLabel,
    subscriptionStartDate: FieldValue.serverTimestamp(),
    subscriptionActivatedAt: FieldValue.serverTimestamp(),
    subscriptionEndDate: endDate,
    subscriptionActivatedBy: adminCtx?.email || 'admin',
    updatedAt: FieldValue.serverTimestamp()
  });

  await db.collection('purchases').add({
    uid,
    email: data.email || '',
    fullName: [data.firstName, data.lastName].filter(Boolean).join(' ') || data.email || uid,
    plan: cleanPlan,
    planLabel: cleanPlan === 'annual' ? 'Annuel' : 'Mensuel',
    method,
    methodLabel,
    amount: cleanAmount,
    reference: String(reference || '').trim(),
    note: String(note || '').trim(),
    source: 'manual',
    activatedBy: adminCtx?.email || 'admin',
    createdAt: FieldValue.serverTimestamp()
  });

  /* ✅ v4.1 — commission ambassadeur sur l'achat manuel d'abonnement. */
  await payReferralCommission(db, FieldValue, uid, cleanAmount, 'achat manuel (console)');

  const notifTitle = '🎉 Premium activé !';
  const notifBody = `Ton abonnement ${cleanPlan === 'annual' ? 'annuel' : 'mensuel'} est actif — paiement ${methodLabel} confirmé par l'équipe.`;

  try {
    await db.collection('users').doc(uid).collection('notifications').add({
      title: notifTitle,
      body: notifBody,
      type: 'success',
      read: false,
      createdAt: FieldValue.serverTimestamp()
    });
  } catch (e) { /* best-effort */ }

  let pushSent = 0;
  let pushFailed = 0;
  const tokens = getPrimaryUserTokens(data);
  if (tokens.length > 0) {
    try {
      const pushResult = await sendPushToUsers(tokens, { title: notifTitle, body: notifBody, type: 'success' });
      pushSent = pushResult.successCount;
      pushFailed = pushResult.failureCount;
      if (pushResult.invalidTokens.length > 0) {
        const invalidSet = new Set(pushResult.invalidTokens);
        const remaining = tokens.filter((t) => !invalidSet.has(t));
        await docRef.update({
          fcmTokens: remaining.length > 0 ? remaining : FieldValue.delete(),
          fcmToken: remaining[0] || FieldValue.delete()
        });
      }
    } catch (e) { console.error('Push manuel:', e.message); }
  }

  try {
    await logAction({
      action: 'manual_purchase',
      target: uid,
      details: { plan: cleanPlan, method, amount: cleanAmount, email: data.email || '' },
      adminEmail: adminCtx?.email,
      adminUid: adminCtx?.uid
    });
  } catch (e) { /* best-effort */ }

  return { ok: true, uid, email: data.email || '', plan: cleanPlan, amount: cleanAmount, endDate: endDate.toISOString(), pushSent, pushFailed };
}

async function getPurchases({ limit: lim = 120 } = {}) {
  const { db } = getAdminServices();
  const cap = Math.max(1, Math.min(Number(lim) || 120, 300));
  const snap = await db.collection('purchases').orderBy('createdAt', 'desc').limit(cap).get();
  const purchases = snap.docs.map((d) => {
    const v = d.data() || {};
    return {
      id: d.id,
      ...v,
      amount: Number(v.amount) || 0,
      createdAt: toISO(v.createdAt)
    };
  });
  return { purchases, total: purchases.length };
}

async function deletePurchase({ id }, adminCtx) {
  const { db, FieldValue } = getAdminServices();
  if (!id) throw { status: 400, message: 'Identifiant de l\'achat manquant.' };
  await db.collection('purchases').doc(String(id)).delete();
  try {
    await logAction({ action: 'purchase_deleted', target: String(id), adminEmail: adminCtx?.email, adminUid: adminCtx?.uid });
  } catch (e) { /* best-effort */ }
  return { ok: true };
}

/* ═══════════════════════════════════════════════════════════════════
   ✅ v9.3 — AMBASSADEURS : la console admin valide (ou refuse) les
   candidatures déposées sur ambassadeur.html et pilote les ambassadeurs
   actifs. Tout est contrôlé d'ici — sans toucher à Firebase console.
   · candidatures : collection `ambassadorApplications` (status pending)
   · ambassadeurs validés : collection `ambassadors` (status active,
     code personnel, stats clics, gains)
   ═══════════════════════════════════════════════════════════════════ */
function genAmbassadorCode(fullName) {
  const letters = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let rnd = '';
  for (let i = 0; i < 5; i++) rnd += letters[Math.floor(Math.random() * letters.length)];
  const base = String(fullName || 'ARV').replace(/[^A-Za-z]/g, '').toUpperCase().slice(0, 4) || 'ARV';
  return `${base}-${rnd}`;
}

async function getAmbassadorApplications() {
  const { db } = getAdminServices();
  const [appsSnap, ambSnap] = await Promise.all([
    db.collection('ambassadorApplications').orderBy('submittedAt', 'desc').limit(200).get().catch(() => null),
    db.collection('ambassadors').limit(300).get().catch(() => null)
  ]);
  const applications = (appsSnap ? appsSnap.docs : []).map((d) => {
    const v = d.data() || {};
    return {
      uid: d.id,
      fullName: v.fullName || null,
      email: v.email || null,
      phone: v.phone || null,
      countryFr: v.countryFr || v.countryIso || null,
      establishment: v.establishment || null,
      promoName: v.promoName || null,
      promoSize: Number(v.promoSize) || 0,
      inviteCount: Number(v.inviteCount) || 0,
      motivation: v.motivation || null,
      status: v.status || 'pending',
      submittedAt: toISO(v.submittedAt),
      processedAt: toISO(v.processedAt),
      processedBy: v.processedBy || null
    };
  });
  const ambassadors = (ambSnap ? ambSnap.docs : []).map((d) => {
    const v = d.data() || {};
    const stats = v.stats || {};
    return {
      uid: d.id,
      fullName: v.fullName || null,
      email: v.email || null,
      code: v.code || null,
      status: v.status || 'active',
      clicks: Number(stats.clicks) || 0,
      earnings: Number(v.earnings) || 0,
      totalEarned: Number(v.totalEarned) || Number(v.earnings) || 0,
      createdAt: toISO(v.createdAt)
    };
  });
  return { applications, ambassadors };
}

async function approveAmbassador({ uid }, adminCtx) {
  const { db, FieldValue } = getAdminServices();
  if (!uid) throw { status: 400, message: 'Candidature manquante.' };
  const appRef = db.collection('ambassadorApplications').doc(String(uid));
  const appSnap = await appRef.get();
  if (!appSnap.exists) throw { status: 404, message: 'Candidature introuvable.' };
  const app = appSnap.data() || {};

  /* nom du candidat : embarqué dans la candidature (v9.3), sinon repli
     sur une lecture users/{uid} — les ambassadeurs sont peu nombreux. */
  let fullName = app.fullName || null;
  let email = app.email || null;
  if (!fullName || !email) {
    try {
      const uSnap = await db.collection('users').doc(String(uid)).get();
      if (uSnap.exists) {
        const u = uSnap.data() || {};
        if (!fullName) fullName = u.fullName || [u.firstName, u.lastName].filter(Boolean).join(' ') || null;
        if (!email) email = u.email || null;
      }
    } catch (e) { /* best-effort */ }
  }

  /* code personnel unique (le site construit le lien ?ref=CODE dessus) */
  const ambRef = db.collection('ambassadors').doc(String(uid));
  const existing = await ambRef.get().catch(() => null);
  let code = existing && existing.exists ? (existing.data() || {}).code : null;
  if (!code) {
    for (let i = 0; i < 5 && !code; i++) {
      const candidate = genAmbassadorCode(fullName);
      const clash = await db.collection('ambassadors').where('code', '==', candidate).limit(1).get();
      if (clash.empty) code = candidate;
    }
    if (!code) code = genAmbassadorCode(fullName) + '-' + Date.now().toString(36).toUpperCase();
  }

  await ambRef.set({
    uid: String(uid),
    fullName: fullName || 'Ambassadeur ARVEXA',
    email: email || null,
    code,
    status: 'active',
    approvedBy: adminCtx?.email || 'admin',
    approvedAt: FieldValue.serverTimestamp(),
    createdAt: (existing && existing.exists && existing.data().createdAt) || FieldValue.serverTimestamp(),
    stats: (existing && existing.exists && existing.data().stats) || { clicks: 0 },
    earnings: (existing && existing.exists && Number(existing.data().earnings)) || 0,
    totalEarned: (existing && existing.exists && Number(existing.data().totalEarned)) || 0,
    ...(app.promoName ? { promoName: app.promoName } : {}),
    ...(app.establishment ? { establishment: app.establishment } : {})
  }, { merge: true });

  await appRef.update({
    status: 'approved',
    processedAt: FieldValue.serverTimestamp(),
    processedBy: adminCtx?.email || 'admin'
  }).catch(() => {});

  try {
    await db.collection('users').doc(String(uid)).collection('notifications').add({
      title: '👑 Bienvenue, Ambassadeur !',
      body: `Ta candidature a été acceptée. Ton code personnel : ${code}. Ouvre la page Ambassadeur pour le découvrir et suivre tes gains.`,
      type: 'success',
      read: false,
      createdAt: FieldValue.serverTimestamp()
    });
  } catch (e) { /* best-effort */ }

  try {
    const tokens = getPrimaryUserTokens(appSnap.exists ? (await db.collection('users').doc(String(uid)).get()).data() : {});
    if (tokens.length > 0) {
      await sendPushToUsers(tokens, {
        title: '👑 Bienvenue, Ambassadeur !',
        body: `Ta candidature a été acceptée — ton code : ${code}`,
        type: 'success'
      }).catch(() => {});
    }
  } catch (e) { /* best-effort */ }

  try {
    await logAction({ action: 'ambassador_approved', target: String(uid), details: { code, email }, adminEmail: adminCtx?.email, adminUid: adminCtx?.uid });
  } catch (e) { /* best-effort */ }

  return { ok: true, code };
}

async function rejectAmbassador({ uid }, adminCtx) {
  const { db, FieldValue } = getAdminServices();
  if (!uid) throw { status: 400, message: 'Candidature manquante.' };
  const appRef = db.collection('ambassadorApplications').doc(String(uid));
  const appSnap = await appRef.get();
  if (!appSnap.exists) throw { status: 404, message: 'Candidature introuvable.' };

  await appRef.update({
    status: 'rejected',
    processedAt: FieldValue.serverTimestamp(),
    processedBy: adminCtx?.email || 'admin'
  }).catch(() => {});

  try {
    await db.collection('users').doc(String(uid)).collection('notifications').add({
      title: 'Candidature ambassadeur',
      body: "Ta candidature n'a pas été retenue pour le moment. Tu pourras la retenter plus tard.",
      type: 'warning',
      read: false,
      createdAt: FieldValue.serverTimestamp()
    });
  } catch (e) { /* best-effort */ }

  try {
    await logAction({ action: 'ambassador_rejected', target: String(uid), adminEmail: adminCtx?.email, adminUid: adminCtx?.uid });
  } catch (e) { /* best-effort */ }
  return { ok: true };
}

async function revokeAmbassador({ uid }, adminCtx) {
  const { db, FieldValue } = getAdminServices();
  if (!uid) throw { status: 400, message: 'Ambassadeur manquant.' };
  await db.collection('ambassadors').doc(String(uid)).set({
    status: 'revoked',
    revokedAt: FieldValue.serverTimestamp(),
    revokedBy: adminCtx?.email || 'admin'
  }, { merge: true });
  try {
    await logAction({ action: 'ambassador_revoked', target: String(uid), adminEmail: adminCtx?.email, adminUid: adminCtx?.uid });
  } catch (e) { /* best-effort */ }
  return { ok: true };
}

/* ═══════════════════════════════════════════════════════════════════
   ✅ v9.4 — MARKETPLACE : PACKS DE REQUÊTES, DEMANDES MANUELLES &
   CODES DE RECHARGEMENT (principe « carte de crédit téléphonique »).

   Le propriétaire vend maintenant TOUT par WhatsApp :
   · l'élève tape « Manuel » sur un pack → la demande s'enregistre côté
     site (users/{uid}.manualPackRequest) et WhatsApp s'ouvre avec le
     message prérempli ;
   · l'élève paie → le propriétaire lui donne UN CODE DE RECHARGEMENT
     (comme une carte de crédit phone) → l'élève entre le code dans la
     Marketplace → le serveur crédite sa réserve ;
   · ou le propriétaire active directement le pack depuis la console
     (email de l'élève + type de requête).

   Catalogue : MIROIR EXACT de CREDIT_PACKS (api/creer-checkout.mjs côté
   site) — mêmes titres, mêmes prix, mêmes réserves. Jamais depuis le
   client : le client ne peut ni créer un code, ni créditer (règles
   Firestore : recharge_codes = lecture/écriture refusées au SDK web).
   ═══════════════════════════════════════════════════════════════════ */
const RECHARGE_PACKS = {
  'resume-1':  { title: 'Résumé · 1 requête',     credits: 1,  validityDays: 30, price: 300,  creditPage: 'resume' },
  'resume-5':  { title: 'Résumé · 5 requêtes',    credits: 5,  validityDays: 30, price: 700,  creditPage: 'resume' },
  'resume-12': { title: 'Résumé · 12 requêtes',   credits: 12, validityDays: 30, price: 1500, creditPage: 'resume' },
  'exam-1':    { title: 'Examen · 1 requête',     credits: 1,  validityDays: 30, price: 350,  creditPage: 'exam' },
  'exam-5':    { title: 'Examen · 5 requêtes',    credits: 5,  validityDays: 30, price: 750,  creditPage: 'exam' },
  'exam-10':   { title: 'Examen · 10 requêtes',   credits: 10, validityDays: 30, price: 1500, creditPage: 'exam' },
  'flash-1':   { title: 'Flash Cards · 1 requête',  credits: 1,  validityDays: 30, price: 200,  creditPage: 'flash' },
  'flash-5':   { title: 'Flash Cards · 5 requêtes', credits: 5,  validityDays: 30, price: 500,  creditPage: 'flash' },
  'flash-12':  { title: 'Flash Cards · 12 requêtes', credits: 12, validityDays: 30, price: 1000, creditPage: 'flash' }
};
const RECHARGE_PAGE_LABELS = {
  resume: 'Résumé', chat: 'Chat', exam: 'Examen', flash: 'Flash Cards', global: 'Global'
};
/* Alphabet sans ambiguïté (pas de 0/O, 1/I/L) — l'élève recopie le code
   depuis WhatsApp : chaque caractère doit se lire sans hésitation. */
const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';

function normalizeRechargeCode(raw) {
  return String(raw || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
}

function genRechargeCode() {
  let body = '';
  for (let i = 0; i < 8; i++) body += CODE_ALPHABET[Math.floor(Math.random() * CODE_ALPHABET.length)];
  const pretty = `ARV-${body.slice(0, 4)}-${body.slice(4)}`;
  return { pretty, docId: 'ARV' + body };
}

/* ── Crédite le pack d'un élève (même maths que api/_credits.js côté
      site : réserve dédiée + validité cumulée à la fin du pack courant,
      personne ne perd un seul jour de validité). ──
   ✅ v4.1 — CORRECTION MAJEURE (constat du propriétaire : « je recharge 5
      requêtes pour les résumés, et résumé + flash cards + examen gagnent
      tous les 5 ») : la fonction ne lisait que `page` alors que les packs
      du catalogue portent leur réserve dans `creditPage` → page undefined
      → le pack tombait dans la RÉSERVE COMMUNE (aiCredits), que les trois
      compteurs affichent tous. Désormais : `page` OU `creditPage`, et si
      la réserve cible est inconnue on REFUSE (jamais de rechargement
      silencieux dans la réserve commune — chacun a pour lui). */
const PACK_PAGE_FIELD = { resume: 'aiCreditsResume', chat: 'aiCreditsChat', exam: 'aiCreditsExam', flash: 'aiCreditsFlash' };

async function creditPackToUser(db, uid, { credits, validityDays, page, creditPage }) {
  const amount = Math.max(1, Math.floor(Number(credits) || 0));
  const days = Math.max(1, Math.floor(Number(validityDays) || 30));
  const pageKey = ['resume', 'chat', 'exam', 'flash'].includes(String(page || creditPage || ''))
    ? String(page || creditPage)
    : null;
  const pageField = pageKey ? PACK_PAGE_FIELD[pageKey] : null;
  if (!pageField) {
    throw { status: 400, message: 'Réserve cible inconnue pour ce pack — activation refusée (les requêtes restent séparées par outil, jamais dans la réserve commune).' };
  }
  const userRef = db.collection('users').doc(uid);
  return db.runTransaction(async (tx) => {
    const snap = await tx.get(userRef);
    const data = snap.exists ? snap.data() : {};
    let expiryMs = 0;
    if (data?.creditsExpiry?.toDate) expiryMs = data.creditsExpiry.toDate().getTime();
    else if (data?.creditsExpiry?.seconds) expiryMs = data.creditsExpiry.seconds * 1000;
    const now = Date.now();
    const base = expiryMs > now ? expiryMs : now;
    const newExpiry = new Date(base + days * 24 * 60 * 60 * 1000);
    /* ✅ v4.1 — un pack a TOUJOURS sa réserve dédiée (le champ de la réserve
       commune aiCredits n'est plus jamais écrit ici) ; on renvoie aussi le
       solde réellement DÉPENSABLE (réserve dédiée + réserve commune héritée,
       comme l'affichent les compteurs du site) pour des notifications vraies. */
    const current = Math.max(0, Number(data?.[pageField] || 0));
    const globalCredits = Math.max(0, Number(data?.aiCredits || 0));
    tx.update(userRef, {
      [pageField]: current + amount,
      creditsExpiry: newExpiry,
      creditsUpdatedAt: new Date()
    });
    return {
      credits: current + amount,
      pageCredits: current + amount,
      globalCredits,
      spendable: current + amount + globalCredits,
      creditPage: pageKey,
      expiryMs: newExpiry.getTime()
    };
  });
}

/* ── Archive la vente dans les DEUX journaux (console Finances = collection
      top-level `purchases` ; bibliothèque de l'élève = sous-collection
      users/{uid}/purchases). ── */
async function archivePackPurchase(db, { uid, email, fullName, pack, source, activatedBy, expiresMs, purchaseRef }) {
  const { FieldValue } = getAdminServices();
  const common = {
    kind: 'credits',
    packId: pack.packId,
    title: pack.title,
    credits: pack.credits,
    creditPage: pack.creditPage,
    validityDays: pack.validityDays,
    amount: pack.price,
    status: 'granted',
    source,
    activatedBy: activatedBy || 'admin',
    createdAt: FieldValue.serverTimestamp()
  };
  try {
    await db.collection('purchases').add({
      ...common,
      uid,
      email: email || '',
      fullName: fullName || email || uid,
      method: 'whatsapp',
      methodLabel: 'WhatsApp',
      reference: purchaseRef || '',
      note: source === 'request' ? 'Demande manuelle (WhatsApp) validée' : 'Activation manuelle (console)',
      expiresAt: expiresMs ? new Date(expiresMs) : null
    });
  } catch (e) { /* best-effort */ }
  try {
    await db.collection('users').doc(uid).collection('purchases').doc(String(purchaseRef || ('pack-' + Date.now().toString(36)))).set({
      ...common,
      expiresAt: expiresMs ? new Date(expiresMs) : null
    });
  } catch (e) { /* best-effort */ }
}

async function notifyPackGranted(db, uid, data, pack, balance) {
  const { FieldValue } = getAdminServices();
  const pageLabel = RECHARGE_PAGE_LABELS[pack.creditPage] || 'requêtes';
  /* ✅ v4.1 — le solde annoncé = solde DÉPENSABLE de l'outil (réserve dédiée
     + réserve commune héritée), exactement ce que l'élève voit sur le site. */
  const spendable = Number(balance.spendable ?? balance.credits ?? 0);
  const notifTitle = '⚡ Requêtes ajoutées !';
  const notifBody = `+${pack.credits} requête${pack.credits > 1 ? 's' : ''} ${pack.title} — réserve ${pageLabel} : ${spendable}. Valable ${pack.validityDays} jours.`;
  try {
    await db.collection('users').doc(String(uid)).collection('notifications').add({
      title: notifTitle,
      body: notifBody,
      type: 'success',
      read: false,
      createdAt: FieldValue.serverTimestamp()
    });
  } catch (e) { /* best-effort */ }
  const tokens = getPrimaryUserTokens(data);
  if (tokens.length > 0) {
    try {
      const pushResult = await sendPushToUsers(tokens, { title: notifTitle, body: notifBody, type: 'success' });
      if (pushResult.invalidTokens.length > 0) {
        const invalidSet = new Set(pushResult.invalidTokens);
        const remaining = tokens.filter((t) => !invalidSet.has(t));
        await db.collection('users').doc(String(uid)).update({
          fcmTokens: remaining.length > 0 ? remaining : FieldValue.delete(),
          fcmToken: remaining[0] || FieldValue.delete()
        }).catch(() => {});
      }
      return pushResult;
    } catch (e) { /* best-effort */ }
  }
  return null;
}

/* ── ACTIVER UN PACK : depuis la console (email + type de requête) ou
      depuis une demande manuelle en attente. ── */
async function activateUserPack(body, adminCtx) {
  const { db, FieldValue } = getAdminServices();
  const packId = String(body.packId || '').trim();
  const pack = RECHARGE_PACKS[packId];
  if (!pack) throw { status: 400, message: 'Type de requête inconnu : ' + packId };

  const { docRef, data } = await resolveUserByEmailOrUid(body);
  const uid = docRef.id;
  const fullName = [data.firstName, data.lastName].filter(Boolean).join(' ') || data.email || uid;

  const requestId = String(body.requestId || '').trim();
  const pending = data.manualPackRequest;
  const closesRequest = !!(requestId && pending && pending.requestId === requestId && (pending.status === 'pending' || !pending.status));

  const balance = await creditPackToUser(db, uid, pack);

  const updates = {
    creditsUpdatedAt: new Date(),
    updatedAt: FieldValue.serverTimestamp()
  };
  if (closesRequest) {
    updates['manualPackRequest.status'] = 'approved';
    updates['manualPackRequest.approvedAt'] = new Date().toISOString();
    updates['manualPackRequest.approvedBy'] = adminCtx?.email || 'admin';
  }
  await docRef.update(updates);

  await archivePackPurchase(db, {
    uid, email: data.email || '', fullName, pack,
    source: closesRequest ? 'request' : 'admin',
    activatedBy: adminCtx?.email || 'admin',
    expiresMs: balance.expiryMs,
    purchaseRef: requestId || null
  });

  await notifyPackGranted(db, uid, data, pack, balance);

  try {
    await logAction({
      action: closesRequest ? 'pack_request_approved' : 'pack_activated',
      target: data.email || uid,
      details: { packId, title: pack.title, credits: pack.credits, price: pack.price },
      adminEmail: adminCtx?.email,
      adminUid: adminCtx?.uid
    });
  } catch (e) { /* best-effort */ }

  return {
    ok: true,
    uid,
    email: data.email || '',
    packId,
    title: pack.title,
    credits: pack.credits,
    creditPage: balance.creditPage || pack.creditPage || null,
    /* ✅ v4.1 — la console annonce le solde DÉPENSABLE (réserve dédiée +
       commune), fidèle aux compteurs du site. */
    balance: Number(balance.spendable ?? balance.credits),
    expiryMs: balance.expiryMs,
    closesRequest
  };
}

async function rejectPackRequest({ uid }, adminCtx) {
  const { db, FieldValue } = getAdminServices();
  if (!uid) throw { status: 400, message: 'Demande manquante.' };
  const userRef = db.collection('users').doc(String(uid));
  const snap = await userRef.get();
  if (!snap.exists) throw { status: 404, message: 'Utilisateur introuvable.' };
  const data = snap.data();
  if (!data.manualPackRequest) throw { status: 404, message: 'Aucune demande de pack en attente pour cet élève.' };

  await userRef.update({
    'manualPackRequest.status': 'rejected',
    'manualPackRequest.rejectedAt': new Date().toISOString(),
    'manualPackRequest.rejectedBy': adminCtx?.email || 'admin',
    updatedAt: FieldValue.serverTimestamp()
  });

  try {
    await db.collection('users').doc(String(uid)).collection('notifications').add({
      title: '❌ Demande refusée',
      body: "Ta demande de pack n'a pas pu être validée. Contacte l'équipe sur WhatsApp si tu as déjà payé.",
      type: 'error',
      read: false,
      createdAt: FieldValue.serverTimestamp()
    });
  } catch (e) { /* best-effort */ }

  try {
    await logAction({ action: 'pack_request_rejected', target: data.email || String(uid), adminEmail: adminCtx?.email, adminUid: adminCtx?.uid });
  } catch (e) { /* best-effort */ }
  return { ok: true };
}

/* ── CODES DE RECHARGEMENT : génération par lots (comme des cartes de
      crédit prépayées). Le code existe dans Firestore AVANT d'être donné
      à l'élève ; il n'est utilisable QU'UNE FOIS. ── */
async function createRechargeCodes({ packId, count = 1 }, adminCtx) {
  const { db, FieldValue } = getAdminServices();
  const pack = RECHARGE_PACKS[String(packId || '').trim()];
  if (!pack) throw { status: 400, message: 'Type de requête inconnu : ' + packId };
  const n = Math.max(1, Math.min(Math.floor(Number(count) || 1), 50));
  const codes = [];
  const nowIso = new Date().toISOString();
  for (let i = 0; i < n; i++) {
    let created = null;
    for (let attempt = 0; attempt < 6 && !created; attempt++) {
      const { pretty, docId } = genRechargeCode();
      try {
        await db.collection('recharge_codes').doc(docId).create({
          code: pretty,
          /* ✅ v4.1 — BUG RÉEL : `pack.packId` n'existe pas dans le catalogue
             (les entrées portent `creditPage`) → tous les codes étaient nés
             avec packId: undefined, et un code ancien sans creditPage
             retombait « réserve commune ». Le VRAI identifiant du pack est
             désormais stocké : la relecture côté site (recharger-code.mjs)
             retrouve toujours la réserve cible dans le catalogue. */
          packId,
          title: pack.title,
          credits: pack.credits,
          creditPage: pack.creditPage,
          validityDays: pack.validityDays,
          price: pack.price,
          status: 'unused',
          createdAt: FieldValue.serverTimestamp(),
          createdAtIso: nowIso,
          createdBy: adminCtx?.email || 'admin'
        });
        created = { code: pretty, id: docId, packId: pack.packId, title: pack.title, credits: pack.credits, price: pack.price };
      } catch (e) { /* collision improbable → nouvel essai */ }
    }
    if (created) codes.push(created);
    else throw { status: 500, message: 'Génération impossible — réessaie.' };
  }
  try {
    await logAction({
      action: 'recharge_codes_created',
      target: pack.packId,
      details: { count: codes.length, codes: codes.map((c) => c.code) },
      adminEmail: adminCtx?.email,
      adminUid: adminCtx?.uid
    });
  } catch (e) { /* best-effort */ }
  return { ok: true, codes, catalog: RECHARGE_PACKS };
}

async function getRechargeCodes({ status, limit: lim = 200 } = {}) {
  const { db } = getAdminServices();
  const cap = Math.max(1, Math.min(Number(lim) || 200, 500));
  let snap;
  try {
    snap = await db.collection('recharge_codes').orderBy('createdAt', 'desc').limit(cap).get();
  } catch (e) {
    snap = await db.collection('recharge_codes').limit(cap).get();
  }
  const codes = [];
  snap.forEach((d) => {
    const v = d.data() || {};
    const st = v.status || 'unused';
    if (status && status !== 'all' && st !== status) return;
    codes.push({
      id: d.id,
      code: v.code || d.id,
      packId: v.packId || null,
      title: v.title || null,
      credits: Number(v.credits) || 0,
      creditPage: v.creditPage || null,
      validityDays: Number(v.validityDays) || 30,
      price: Number(v.price) || 0,
      status: st,
      createdAt: toISO(v.createdAt) || v.createdAtIso || null,
      createdBy: v.createdBy || null,
      usedBy: v.usedBy || null,
      usedByEmail: v.usedByEmail || null,
      usedAt: toISO(v.usedAt)
    });
  });
  /* Stats sur TOUTE la collection (agrégat léger, sans lecture des docs) */
  let stats = { total: 0, unused: 0, used: 0, valueUnused: 0, valueUsed: 0 };
  try {
    const allSnap = await db.collection('recharge_codes').get();
    allSnap.forEach((d) => {
      const v = d.data() || {};
      const st = v.status || 'unused';
      stats.total++;
      if (st === 'used') { stats.used++; stats.valueUsed += Number(v.price) || 0; }
      else { stats.unused++; stats.valueUnused += Number(v.price) || 0; }
    });
  } catch (e) { /* best-effort — stats approximatives sur la page */ }
  return { codes, stats, catalog: RECHARGE_PACKS };
}

async function deleteRechargeCode({ id }, adminCtx) {
  const { db } = getAdminServices();
  if (!id) throw { status: 400, message: 'Identifiant du code manquant.' };
  const ref = db.collection('recharge_codes').doc(String(id));
  const snap = await ref.get();
  if (!snap.exists) throw { status: 404, message: 'Code introuvable.' };
  if ((snap.data() || {}).status === 'used') throw { status: 400, message: 'Ce code a déjà été utilisé — il ne peut pas être supprimé (traçabilité).' };
  await ref.delete();
  try {
    await logAction({ action: 'recharge_code_deleted', target: String(id), adminEmail: adminCtx?.email, adminUid: adminCtx?.uid });
  } catch (e) { /* best-effort */ }
  return { ok: true };
}

module.exports = async function handler(request, response) {
  applyCors(request, response);

  if (request.method === 'OPTIONS') return response.status(204).end();

  if (request.method !== 'POST') {
    response.setHeader('Allow', 'POST');
    return jsonError(response, 405, 'Méthode non autorisée.');
  }

  if (rateLimited(clientIp(request))) {
    return jsonError(response, 429, 'Trop de demandes. Réessaie.');
  }

  const body = request.body && typeof request.body === 'object' ? request.body : {};
  const action = body.action;

  // ⚡ ACTIONS PUBLIQUES (n'importe quel user connecté)

  if (action === 'notifyNewSubscriptionRequest') {
    const user = await verifyFirebaseToken(request);
    if (!user) return jsonError(response, 401, 'Connexion requise.');
    try {
      return response.status(200).json(await notifyNewSubscriptionRequest(body));
    } catch (e) {
      console.error('notifyNewSubscriptionRequest error:', e.message);
      return jsonError(response, 500, e.message || 'Erreur serveur.');
    }
  }

  if (action === 'notifyNewSignup') {
    const user = await verifyFirebaseToken(request);
    if (!user) return jsonError(response, 401, 'Connexion requise.');
    try {
      return response.status(200).json(await notifyNewSignup(body));
    } catch (e) {
      console.error('notifyNewSignup error:', e.message);
      return jsonError(response, 500, e.message || 'Erreur serveur.');
    }
  }

  // 🔒 Toutes les autres actions → admin requis
  let adminContext;
  try {
    adminContext = await requireAdmin(request);
  } catch (e) {
    if (e.status) {
      return jsonError(response, e.status, e.message, e.details ? { details: e.details } : {});
    }
    console.error('[ADMIN] Config error:', e.message, '|', e.details || '');
    return jsonError(response, 503, e.message || 'Service temporairement indisponible.', {
      details: e.details || 'unknown'
    });
  }

  try {
    switch (action) {
      case 'checkAdmin': return response.status(200).json(await checkAdmin());
      case 'getDashboard': return response.status(200).json(await getDashboard());
      case 'getStats': return response.status(200).json(await getStats());
      case 'getAnalytics': return response.status(200).json(await getAnalytics(body));
      case 'getAnalyticsHealth': return response.status(200).json(await getAnalyticsHealth());
      case 'getRetention': return response.status(200).json(await getRetention());

      case 'getSubscriptions': return response.status(200).json(await getSubscriptions());
      case 'getUsers': return response.status(200).json(await getUsers(body));
      case 'getUserDetail': return response.status(200).json(await getUserDetail(body));
      case 'approveSubscription': return response.status(200).json(await approveSubscription(body, adminContext));
      case 'rejectSubscription': return response.status(200).json(await rejectSubscription(body, adminContext));
      case 'giftPremium': return response.status(200).json(await giftPremium(body, adminContext));
      case 'revokePremium': return response.status(200).json(await revokePremium(body, adminContext));
      case 'toggleBlockUser': return response.status(200).json(await toggleBlockUser(body, adminContext));
      case 'promoteUser': return response.status(200).json(await promoteUser(body, adminContext));
      case 'demoteUser': return response.status(200).json(await demoteUser(body, adminContext));
      case 'deleteUser': return response.status(200).json(await deleteUser(body, adminContext));

      case 'sendNotification': return response.status(200).json(await sendNotification(body, adminContext));
      case 'getNotificationHistory': return response.status(200).json(await getNotificationHistory());

      case 'getAvis': return response.status(200).json(await getAvis());
      case 'getLogs': return response.status(200).json(await getLogs(body));
      case 'logAction': return response.status(200).json(await logAction({
        ...body,
        adminEmail: adminContext.email,
        adminUid: adminContext.uid
      }));

      case 'getPromos': return response.status(200).json(await getPromos());
      case 'createPromo': return response.status(200).json(await createPromo(body, adminContext));
      case 'deletePromo': return response.status(200).json(await deletePromo(body, adminContext));

      case 'getBanned': return response.status(200).json(await getBanned());
      case 'unbanUser': return response.status(200).json(await unbanUser(body, adminContext));

      case 'getPasswordResets': return response.status(200).json(await getPasswordResets());

      case 'toggleMaintenance': return response.status(200).json(await toggleMaintenance(body, adminContext));

      case 'createManualPurchase': return response.status(200).json(await createManualPurchase(body, adminContext));
      case 'getPurchases': return response.status(200).json(await getPurchases(body));
      case 'deletePurchase': return response.status(200).json(await deletePurchase(body, adminContext));

      /* ✅ v9.3 — AMBASSADEURS : validation des candidatures + pilotage */
      case 'getAmbassadorApplications': return response.status(200).json(await getAmbassadorApplications());
      case 'approveAmbassador': return response.status(200).json(await approveAmbassador(body, adminContext));
      case 'rejectAmbassador': return response.status(200).json(await rejectAmbassador(body, adminContext));
      case 'revokeAmbassador': return response.status(200).json(await revokeAmbassador(body, adminContext));

      /* ✅ v9.4 — MARKETPLACE : packs de requêtes, demandes manuelles
         (WhatsApp) et codes de rechargement (principe carte de crédit). */
      case 'activateUserPack': return response.status(200).json(await activateUserPack(body, adminContext));
      case 'rejectPackRequest': return response.status(200).json(await rejectPackRequest(body, adminContext));
      case 'createRechargeCodes': return response.status(200).json(await createRechargeCodes(body, adminContext));
      case 'getRechargeCodes': return response.status(200).json(await getRechargeCodes(body));
      case 'deleteRechargeCode': return response.status(200).json(await deleteRechargeCode(body, adminContext));

      default:
        return jsonError(response, 400, `Action inconnue : "${action}"`);
    }
  } catch (error) {
    console.error(`Admin action "${action}" failed:`, error.message);
    if (error.stack) console.error('Stack:', error.stack);
    if (error.status) return jsonError(response, error.status, error.message);
    return jsonError(response, 500, 'Erreur serveur : ' + error.message);
  }
};
