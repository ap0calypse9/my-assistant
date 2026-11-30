export const getAllowedTelegramUserIds = () => {
    const configured = process.env.ALLOWED_TELEGRAM_USER_IDS?.trim();
    if (!configured) {
        throw new Error('ALLOWED_TELEGRAM_USER_IDS is not configured');
    }
    const entries = configured.split(',').map((entry) => entry.trim());
    const ids = entries.map(Number);
    if (entries.some((entry) => !entry) ||
        ids.some((id) => !Number.isSafeInteger(id) || id <= 0)) {
        throw new Error('ALLOWED_TELEGRAM_USER_IDS must contain comma-separated positive integer IDs');
    }
    return new Set(ids);
};
export const isAllowedTelegramUser = (userId) => getAllowedTelegramUserIds().has(userId);
