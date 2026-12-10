import { adminDb } from '@/lib/firebaseAdmin';
import { createNotification } from '@/lib/notifications';
import { FieldValue } from 'firebase-admin/firestore';

export const INACTIVITY_DELETE_DAYS = 45; // 1.5 months
export const WARNING_BEFORE_DELETION_DAYS = 7;
export const INACTIVITY_WARNING_DAYS = INACTIVITY_DELETE_DAYS - WARNING_BEFORE_DELETION_DAYS; // 38 days
const MS_PER_DAY = 24 * 60 * 60 * 1000;
const FIRESTORE_BATCH_LIMIT = 450;

export function extractMemberEmails(members: unknown): string[] {
    if (!Array.isArray(members)) return [];
    const emails = new Set<string>();
    for (const member of members) {
        if (typeof member === 'string' && member.trim()) {
            emails.add(member.trim());
        } else if (member && typeof member === 'object' && 'email' in member) {
            const email = (member as { email?: unknown }).email;
            if (typeof email === 'string' && email.trim()) {
                emails.add(email.trim());
            }
        }
    }
    return Array.from(emails);
}

async function applyWritesInChunks(
    operations: Array<(batch: FirebaseFirestore.WriteBatch) => void>
): Promise<void> {
    for (let i = 0; i < operations.length; i += FIRESTORE_BATCH_LIMIT) {
        const batch = adminDb.batch();
        const chunk = operations.slice(i, i + FIRESTORE_BATCH_LIMIT);
        for (const op of chunk) {
            op(batch);
        }
        await batch.commit();
    }
}

export async function deleteHouseAndAllData(houseId: string, members: unknown[] = []): Promise<void> {
    const houseRef = adminDb.collection('houses').doc(houseId);
    const houseSnap = await houseRef.get();

    const resolvedMembers = members.length > 0
        ? extractMemberEmails(members)
        : extractMemberEmails(houseSnap.exists ? houseSnap.data()?.members : []);

    const [
        expensesSnap,
        todosSnap,
        settlementsSnap,
        fundDepositsSnap,
        mealStatusesSnap,
        pendingPaymentsSnap,
        joinRequestsSnap,
        pendingUsersSnap,
        houseNotifsSnap,
        memberSnaps
    ] = await Promise.all([
        adminDb.collection('expenses').where('houseId', '==', houseId).get(),
        adminDb.collection('shopping_todos').where('houseId', '==', houseId).get(),
        adminDb.collection('settlements').where('houseId', '==', houseId).get(),
        adminDb.collection('fundDeposits').where('houseId', '==', houseId).get(),
        adminDb.collection('mealStatuses').where('houseId', '==', houseId).get(),
        houseRef.collection('pendingPayments').get(),
        houseRef.collection('joinRequests').get(),
        adminDb.collection('users').where('pendingHouseId', '==', houseId).get(),
        adminDb.collection('notifications').where('metadata.houseId', '==', houseId).get(),
        resolvedMembers.length > 0
            ? adminDb.getAll(...resolvedMembers.map(email => adminDb.collection('users').doc(email)))
            : Promise.resolve([] as FirebaseFirestore.DocumentSnapshot[])
    ]);

    const writeOps: Array<(batch: FirebaseFirestore.WriteBatch) => void> = [];

    for (const userSnap of memberSnaps) {
        if (userSnap.exists) {
            writeOps.push(batch => batch.update(userSnap.ref, { houseId: null }));
        }
    }

    for (const userDoc of pendingUsersSnap.docs) {
        writeOps.push(batch =>
            batch.update(userDoc.ref, {
                pendingHouseId: FieldValue.delete(),
                pendingHouseName: FieldValue.delete(),
                pendingHouseStatus: FieldValue.delete(),
            })
        );
    }

    const docSnapshotsToDelete = [
        ...expensesSnap.docs,
        ...todosSnap.docs,
        ...settlementsSnap.docs,
        ...fundDepositsSnap.docs,
        ...mealStatusesSnap.docs,
        ...pendingPaymentsSnap.docs,
        ...joinRequestsSnap.docs,
        ...houseNotifsSnap.docs,
    ];

    for (const docSnap of docSnapshotsToDelete) {
        writeOps.push(batch => batch.delete(docSnap.ref));
    }

    if (houseSnap.exists) {
        writeOps.push(batch => batch.delete(houseRef));
    }

    await applyWritesInChunks(writeOps);
}

async function cleanupInactivityWarningNotifications(houseId: string): Promise<void> {
    try {
        const notifsSnap = await adminDb
            .collection('notifications')
            .where('metadata.houseId', '==', houseId)
            .get();

        const warningDocs = notifsSnap.docs.filter(
            doc => doc.data()?.metadata?.warningType === 'inactivity_deletion'
        );

        if (warningDocs.length > 0) {
            await applyWritesInChunks(warningDocs.map(doc => batch => batch.delete(doc.ref)));
        }
    } catch (err) {
        console.error(`Error cleaning up inactivity warning notifications for house ${houseId}:`, err);
    }
}

export async function touchHouseActivity(houseId: string, now: Date = new Date()): Promise<void> {
    if (!houseId) return;

    try {
        const houseRef = adminDb.collection('houses').doc(houseId);
        const houseSnap = await houseRef.get();
        if (!houseSnap.exists) return;

        const houseData = houseSnap.data() || {};
        const hadWarning = Boolean(houseData.inactivityWarningSentAt || houseData.scheduledDeletionAt);

        await houseRef.update({
            lastActivityAt: now.toISOString(),
            inactivityWarningSentAt: FieldValue.delete(),
            scheduledDeletionAt: FieldValue.delete(),
        });

        if (hadWarning) {
            await cleanupInactivityWarningNotifications(houseId);
        }
    } catch (err) {
        console.error(`Error updating lastActivityAt for house ${houseId}:`, err);
    }
}

function parseValidDate(value: unknown): Date | null {
    if (!value) return null;
    if (value instanceof Date) {
        return Number.isNaN(value.getTime()) ? null : value;
    }
    if (typeof value === 'string' || typeof value === 'number') {
        const d = new Date(value);
        return Number.isNaN(d.getTime()) ? null : d;
    }
    if (typeof value === 'object' && value !== null && 'toDate' in value && typeof (value as { toDate: () => Date }).toDate === 'function') {
        const d = (value as { toDate: () => Date }).toDate();
        return Number.isNaN(d.getTime()) ? null : d;
    }
    return null;
}

function pickLatestDate(candidates: unknown[], maxBound: Date): Date | null {
    let latest: Date | null = null;
    for (const raw of candidates) {
        const parsed = parseValidDate(raw);
        if (!parsed) continue;
        // Ignore future timestamps if any exist
        const clamped = parsed.getTime() > maxBound.getTime() ? maxBound : parsed;
        if (!latest || clamped.getTime() > latest.getTime()) {
            latest = clamped;
        }
    }
    return latest;
}

export async function resolveHouseLastActivityAt(
    houseSnap: FirebaseFirestore.QueryDocumentSnapshot | FirebaseFirestore.DocumentSnapshot,
    now: Date = new Date()
): Promise<{ lastActivityAt: Date; needsBackfill: boolean }> {
    const houseData = houseSnap.data() || {};
    const stored = parseValidDate(houseData.lastActivityAt);
    if (stored) {
        return { lastActivityAt: stored, needsBackfill: false };
    }

    const houseId = houseSnap.id;
    const [expensesSnap, todosSnap, settlementsSnap, depositsSnap, mealsSnap] = await Promise.all([
        adminDb.collection('expenses').where('houseId', '==', houseId).get(),
        adminDb.collection('shopping_todos').where('houseId', '==', houseId).get(),
        adminDb.collection('settlements').where('houseId', '==', houseId).get(),
        adminDb.collection('fundDeposits').where('houseId', '==', houseId).get(),
        adminDb.collection('mealStatuses').where('houseId', '==', houseId).get(),
    ]);

    const candidates: unknown[] = [
        houseData.createdAt,
        houseSnap.createTime?.toDate(),
    ];

    if (houseData.memberDetails && typeof houseData.memberDetails === 'object') {
        for (const detail of Object.values(houseData.memberDetails as Record<string, { joinedAt?: unknown; leftDate?: unknown }>)) {
            if (detail) {
                candidates.push(detail.joinedAt, detail.leftDate);
            }
        }
    }

    for (const doc of expensesSnap.docs) {
        const d = doc.data();
        candidates.push(d.date, d.createdAt, d.approvedAt);
    }
    for (const doc of todosSnap.docs) {
        const d = doc.data();
        candidates.push(d.createdAt, d.completedAt);
    }
    for (const doc of settlementsSnap.docs) {
        const d = doc.data();
        candidates.push(d.updatedAt, d.createdAt);
    }
    for (const doc of depositsSnap.docs) {
        const d = doc.data();
        candidates.push(d.createdAt, d.approvedAt);
    }
    for (const doc of mealsSnap.docs) {
        const d = doc.data();
        candidates.push(d.updatedAt);
    }

    const latest = pickLatestDate(candidates, now) || now;
    return { lastActivityAt: latest, needsBackfill: true };
}

export function formatDeletionDate(date: Date): string {
    return date.toLocaleDateString('en-US', {
        year: 'numeric',
        month: 'long',
        day: 'numeric',
        timeZone: 'UTC',
    });
}

export interface InactiveHouseRunSummary {
    checked: number;
    warned: number;
    deleted: number;
    resetWarnings: number;
}

export async function processInactiveHouses(now: Date = new Date()): Promise<InactiveHouseRunSummary> {
    const housesSnap = await adminDb.collection('houses').get();
    const summary: InactiveHouseRunSummary = {
        checked: housesSnap.size,
        warned: 0,
        deleted: 0,
        resetWarnings: 0,
    };

    const warningThresholdMs = INACTIVITY_WARNING_DAYS * MS_PER_DAY;
    const deleteWindowMs = INACTIVITY_DELETE_DAYS * MS_PER_DAY;
    const gracePeriodMs = WARNING_BEFORE_DELETION_DAYS * MS_PER_DAY;

    for (const houseDoc of housesSnap.docs) {
        const houseData = houseDoc.data() || {};
        const houseId = houseDoc.id;
        const houseName = houseData.name || 'your house';
        const members = extractMemberEmails(houseData.members);

        const { lastActivityAt, needsBackfill } = await resolveHouseLastActivityAt(houseDoc, now);
        const warningSentAt = parseValidDate(houseData.inactivityWarningSentAt);
        const scheduledDeletionAt = parseValidDate(houseData.scheduledDeletionAt);

        // If house had activity after the warning was sent, clear the warning state
        if (warningSentAt && lastActivityAt.getTime() > warningSentAt.getTime()) {
            await houseDoc.ref.update({
                lastActivityAt: lastActivityAt.toISOString(),
                inactivityWarningSentAt: FieldValue.delete(),
                scheduledDeletionAt: FieldValue.delete(),
            });
            await cleanupInactivityWarningNotifications(houseId);
            summary.resetWarnings++;
            continue;
        }

        // Case 1: Warning already sent & scheduled deletion date has arrived
        if (warningSentAt && scheduledDeletionAt) {
            if (now.getTime() >= scheduledDeletionAt.getTime()) {
                await deleteHouseAndAllData(houseId, members);
                summary.deleted++;
            } else if (needsBackfill) {
                await houseDoc.ref.update({ lastActivityAt: lastActivityAt.toISOString() });
            }
            continue;
        }

        // Case 2: Inactive >= 38 days (7 days before 1.5-month deletion) -> warn every member
        const inactiveMs = now.getTime() - lastActivityAt.getTime();
        if (inactiveMs >= warningThresholdMs) {
            // Ensure at least 7 full days of notice even for houses already past 45 days on rollout
            const deletionTimestamp = Math.max(
                lastActivityAt.getTime() + deleteWindowMs,
                now.getTime() + gracePeriodMs
            );
            const deletionDate = new Date(deletionTimestamp);
            const formattedDate = formatDeletionDate(deletionDate);

            await houseDoc.ref.update({
                lastActivityAt: lastActivityAt.toISOString(),
                inactivityWarningSentAt: now.toISOString(),
                scheduledDeletionAt: deletionDate.toISOString(),
            });

            const message = `You have not used "${houseName}" for a long time. The house and all of its data will be automatically deleted on ${formattedDate}. Please download all expenses documents before deletion.`;

            await Promise.all(
                members.map(email =>
                    createNotification({
                        userId: email,
                        type: 'house',
                        title: 'House Deletion Warning',
                        message,
                        metadata: {
                            houseId,
                            warningType: 'inactivity_deletion',
                            scheduledDeletionAt: deletionDate.toISOString(),
                        },
                    })
                )
            );

            summary.warned++;
        } else if (needsBackfill) {
            await houseDoc.ref.update({ lastActivityAt: lastActivityAt.toISOString() });
        }
    }

    return summary;
}
