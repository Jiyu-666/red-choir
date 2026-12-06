const STORAGE_KEY = 'dolce_user_profile_v1';
const ID_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const VALID_PART_IDS = new Set(['S', 'A', 'T', 'B']);
const MAX_NICKNAME_LENGTH = 16;

const PART_OPTIONS = [
    { id: 'S', label: '女高 S' },
    { id: 'A', label: '女低 A' },
    { id: 'T', label: '男高 T' },
    { id: 'B', label: '男低 B' },
];

const PART_LABELS = Object.fromEntries(PART_OPTIONS.map((opt) => [opt.id, opt.label]));

function formatPartLabel(code) {
    if (typeof code !== 'string') return '';
    return PART_LABELS[code] || '';
}

function generateUserId() {
    let suffix = '';
    for (let i = 0; i < 6; i += 1) {
        const idx = Math.floor(Math.random() * ID_ALPHABET.length);
        suffix += ID_ALPHABET[idx];
    }
    return `RC-${suffix}`;
}

function normalizeNickname(raw) {
    if (typeof raw !== 'string') return '';
    return raw.trim().slice(0, MAX_NICKNAME_LENGTH);
}

function normalizePart(raw) {
    return typeof raw === 'string' && VALID_PART_IDS.has(raw) ? raw : '';
}

function readRawProfile() {
    try {
        if (typeof wx === 'undefined' || typeof wx.getStorageSync !== 'function') {
            return null;
        }
        const stored = wx.getStorageSync(STORAGE_KEY);
        return stored && typeof stored === 'object' ? stored : null;
    } catch (_) {
        return null;
    }
}

function writeRawProfile(profile) {
    try {
        if (typeof wx !== 'undefined' && typeof wx.setStorageSync === 'function') {
            wx.setStorageSync(STORAGE_KEY, profile);
        }
    } catch (_) {
        /* 存储不可用时静默忽略 */
    }
}

function getUserProfile() {
    const raw = readRawProfile();
    const existingId = raw && typeof raw.userId === 'string' && raw.userId.trim() ? raw.userId.trim() : '';
    const userId = existingId || generateUserId();
    const profile = {
        userId,
        nickname: normalizeNickname(raw && raw.nickname),
        defaultPart: normalizePart(raw && raw.defaultPart),
    };
    if (!existingId) {
        writeRawProfile(profile);
    }
    return profile;
}

function saveUserProfile(patch = {}) {
    const current = getUserProfile();
    const safePatch = patch && typeof patch === 'object' ? patch : {};
    const next = {
        userId: current.userId,
        nickname: safePatch.nickname !== undefined ? normalizeNickname(safePatch.nickname) : current.nickname,
        defaultPart: safePatch.defaultPart !== undefined ? normalizePart(safePatch.defaultPart) : current.defaultPart,
    };
    writeRawProfile(next);
    return next;
}

module.exports = {
    STORAGE_KEY,
    PART_OPTIONS,
    formatPartLabel,
    getUserProfile,
    saveUserProfile,
};
