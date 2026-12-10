import { onSchedule } from 'firebase-functions/v2/scheduler';
import * as admin from 'firebase-admin';

admin.initializeApp();
const db = admin.firestore();

export const birthdayReminderCron = onSchedule('every 30 minutes', async (event) => {
    try {
        const nowUtc = new Date();
        console.log(`Starting birthdayReminderCron at ${nowUtc.toISOString()}`);

        const targetOffsets: number[] = [];

        // Check all standard 30-minute offsets (-12h to +14h)
        for (let offset = -840; offset <= 720; offset += 30) {
            const localTime = new Date(nowUtc.getTime() - (offset * 60000));
            const h = localTime.getUTCHours();

            // When running hourly (e.g. at :15 past), we check if the user's LOCAL time 
            // is within roughly 30 minutes of our targets (23:00 or 00:00).
            // A more robust check for hourly runs:
            // Is it 23:00-23:59 (Remind) or 00:00-00:59 (Wish)?
            if (h === 23 || h === 0) {
                targetOffsets.push(offset);
            }
        }

        if (targetOffsets.length === 0) {
            console.log("No timezones currently in the 23:00 or 00:00 windows.");
            return;
        }

        console.log(`Checking users in offsets: ${targetOffsets.join(', ')}`);

        const usersSnapshot = await db.collection('users')
            .where('utcOffset', 'in', targetOffsets)
            .get();

        if (usersSnapshot.empty) {
            console.log(`No users found in these timezones.`);
            return;
        }

        console.log(`Processing ${usersSnapshot.size} users.`);
        const notificationsToSend: { token: string, title: string, body: string, icon?: string, badgeCount?: number }[] = [];

        // Pre-fetch all houses to check memberships
        const housesSnapshot = await db.collection('houses').get();
        const allHouses = housesSnapshot.docs.map(doc => ({ id: doc.id, ...doc.data() as any }));

        for (const userDoc of usersSnapshot.docs) {
            const userData = userDoc.data();
            const { email, utcOffset, fcmToken } = userData;

            if (!fcmToken || typeof utcOffset !== 'number') continue;

            const userLocalTime = new Date(nowUtc.getTime() - (utcOffset * 60000));
            const localHours = userLocalTime.getUTCHours();

            // A. Birthday Reminder Logic (for housemates tomorrow)
            if (localHours === 23) {
                const tomorrowLocal = new Date(userLocalTime);
                tomorrowLocal.setUTCDate(tomorrowLocal.getUTCDate() + 1);
                const day = tomorrowLocal.getUTCDate().toString().padStart(2, '0');
                const month = (tomorrowLocal.getUTCMonth() + 1).toString().padStart(2, '0');
                const tomorrowBirthdayStr = `${month}-${day}`;

                const userHouses = allHouses.filter(h => h.members && h.members.includes(email));

                for (const house of userHouses) {
                    const members = house.members || [];
                    const memberDetails = house.memberDetails || {};

                    for (const memberEmail of members) {
                        if (memberEmail === email) continue;

                        const memberData = memberDetails[memberEmail];
                        if (memberData?.birthday === tomorrowBirthdayStr) {
                            const dateKey = userLocalTime.getUTCFullYear() + '-' + (userLocalTime.getUTCMonth() + 1).toString().padStart(2, '0') + '-' + userLocalTime.getUTCDate().toString().padStart(2, '0');
                            const notifId = `cloud_bd_${memberEmail}_${dateKey}_for_${email}`;
                            const notifRef = db.collection('notifications').doc(notifId);
                            const notifSnap = await notifRef.get();

                            if (!notifSnap.exists) {
                                console.log(`Sending reminder to ${email} about ${memberEmail}'s birthday tomorrow.`);
                                let memberPhotoUrl = '';
                                try {
                                    const memberUserSnap = await db.collection('users').doc(memberEmail).get();
                                    if (memberUserSnap.exists) {
                                        memberPhotoUrl = memberUserSnap.data()?.photoUrl || '';
                                    }
                                } catch (e) { }

                                const title = 'Birthday Celebration! 🎂';
                                const message = `Tomorrow is ${memberData.name || memberEmail}'s birthday! Get ready to celebrate! 🎉`;

                                await notifRef.set({
                                    userId: email,
                                    title,
                                    message,
                                    type: 'birthday',
                                    read: false,
                                    senderPhotoUrl: memberPhotoUrl,
                                    createdAt: nowUtc.toISOString()
                                });

                                // Calculate unread count for badge
                                const unreadSnap = await db.collection('notifications')
                                    .where('userId', '==', email)
                                    .where('read', '==', false)
                                    .get();

                                notificationsToSend.push({
                                    token: fcmToken,
                                    title,
                                    body: message,
                                    icon: memberPhotoUrl || undefined,
                                    badgeCount: unreadSnap.size
                                });
                            }
                        }
                    }
                }
            }

            // B. Direct Birthday Wish Logic (at 12:00 AM)
            if (localHours === 0) {
                const day = userLocalTime.getUTCDate().toString().padStart(2, '0');
                const month = (userLocalTime.getUTCMonth() + 1).toString().padStart(2, '0');
                const todayBirthdayStr = `${month}-${day}`;

                if (userData.birthday === todayBirthdayStr) {
                    const dateKey = userLocalTime.getUTCFullYear() + '-' + (userLocalTime.getUTCMonth() + 1).toString().padStart(2, '0') + '-' + userLocalTime.getUTCDate().toString().padStart(2, '0');
                    const notifId = `cloud_bd_wish_${email}_${dateKey}`;
                    const notifRef = db.collection('notifications').doc(notifId);
                    const notifSnap = await notifRef.get();

                    if (!notifSnap.exists) {
                        console.log(`Sending birthday wish to ${email}.`);
                        const title = 'Happy Birthday! 🎉🎂';
                        const message = `Wishing you a fantastic birthday from OurTab! Have a wonderful day! 🎊`;

                        await notifRef.set({
                            userId: email,
                            title,
                            message,
                            type: 'birthday',
                            read: false,
                            createdAt: nowUtc.toISOString()
                        });

                        // Calculate unread count for badge
                        const unreadSnap = await db.collection('notifications')
                            .where('userId', '==', email)
                            .where('read', '==', false)
                            .get();

                        notificationsToSend.push({
                            token: fcmToken,
                            title,
                            body: message,
                            badgeCount: unreadSnap.size
                        });
                    }
                }
            }
        }

        // 3. Batch Send Notifications
        if (notificationsToSend.length > 0) {
            console.log(`Sending ${notificationsToSend.length} push notifications.`);
            for (const n of notificationsToSend as any[]) {
                try {
                    await admin.messaging().send({
                        token: n.token,
                        data: {
                            title: n.title,
                            body: n.body,
                            icon: n.icon || '/icon-192.png',
                            badge: String(n.badgeCount || 0)
                        },
                        apns: {
                            payload: {
                                aps: {
                                    badge: n.badgeCount || 0,
                                    sound: 'default'
                                }
                            }
                        },
                        webpush: {
                            notification: {
                                icon: '/icon512_maskable.png'
                            }
                        }
                    });
                } catch (e) {
                    console.error("Error sending push:", e);
                }
            }
            console.log(`Finished sending birthday push notifications.`);
        } else {
            console.log("No notifications needed this round.");
        }
        return;
    } catch (error) {
        console.error('Error in birthdayReminderCron:', error);
        return;
    }
});

const INACTIVITY_DELETE_DAYS = 45; // 1.5 months
const WARNING_BEFORE_DELETION_DAYS = 7;
const INACTIVITY_WARNING_DAYS = INACTIVITY_DELETE_DAYS - WARNING_BEFORE_DELETION_DAYS;
const MS_PER_DAY = 24 * 60 * 60 * 1000;
const FIRESTORE_BATCH_LIMIT = 450;

function extractMemberEmails(members: unknown): string[] {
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

async function applyWritesInChunks(
    operations: Array<(batch: admin.firestore.WriteBatch) => void>
): Promise<void> {
    for (let i = 0; i < operations.length; i += FIRESTORE_BATCH_LIMIT) {
        const batch = db.batch();
        const chunk = operations.slice(i, i + FIRESTORE_BATCH_LIMIT);
        for (const op of chunk) {
            op(batch);
        }
        await batch.commit();
    }
}

async function deleteHouseAndAllData(houseId: string, members: string[]): Promise<void> {
    const houseRef = db.collection('houses').doc(houseId);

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
        db.collection('expenses').where('houseId', '==', houseId).get(),
        db.collection('shopping_todos').where('houseId', '==', houseId).get(),
        db.collection('settlements').where('houseId', '==', houseId).get(),
        db.collection('fundDeposits').where('houseId', '==', houseId).get(),
        db.collection('mealStatuses').where('houseId', '==', houseId).get(),
        houseRef.collection('pendingPayments').get(),
        houseRef.collection('joinRequests').get(),
        db.collection('users').where('pendingHouseId', '==', houseId).get(),
        db.collection('notifications').where('metadata.houseId', '==', houseId).get(),
        members.length > 0
            ? db.getAll(...members.map(email => db.collection('users').doc(email)))
            : Promise.resolve([] as admin.firestore.DocumentSnapshot[])
    ]);

    const writeOps: Array<(batch: admin.firestore.WriteBatch) => void> = [];

    for (const userSnap of memberSnaps) {
        if (userSnap.exists) {
            writeOps.push(batch => batch.update(userSnap.ref, { houseId: null }));
        }
    }

    for (const userDoc of pendingUsersSnap.docs) {
        writeOps.push(batch =>
            batch.update(userDoc.ref, {
                pendingHouseId: admin.firestore.FieldValue.delete(),
                pendingHouseName: admin.firestore.FieldValue.delete(),
                pendingHouseStatus: admin.firestore.FieldValue.delete(),
            })
        );
    }

    const docsToDelete = [
        ...expensesSnap.docs,
        ...todosSnap.docs,
        ...settlementsSnap.docs,
        ...fundDepositsSnap.docs,
        ...mealStatusesSnap.docs,
        ...pendingPaymentsSnap.docs,
        ...joinRequestsSnap.docs,
        ...houseNotifsSnap.docs,
    ];

    for (const docSnap of docsToDelete) {
        writeOps.push(batch => batch.delete(docSnap.ref));
    }

    writeOps.push(batch => batch.delete(houseRef));
    await applyWritesInChunks(writeOps);
}

async function resolveHouseLastActivity(
    houseDoc: admin.firestore.QueryDocumentSnapshot,
    now: Date
): Promise<{ lastActivityAt: Date; needsBackfill: boolean }> {
    const houseData = houseDoc.data() || {};
    const stored = parseValidDate(houseData.lastActivityAt);
    if (stored) {
        return { lastActivityAt: stored, needsBackfill: false };
    }

    const houseId = houseDoc.id;
    const [expensesSnap, todosSnap, settlementsSnap, depositsSnap, mealsSnap] = await Promise.all([
        db.collection('expenses').where('houseId', '==', houseId).get(),
        db.collection('shopping_todos').where('houseId', '==', houseId).get(),
        db.collection('settlements').where('houseId', '==', houseId).get(),
        db.collection('fundDeposits').where('houseId', '==', houseId).get(),
        db.collection('mealStatuses').where('houseId', '==', houseId).get(),
    ]);

    const candidates: unknown[] = [houseData.createdAt, houseDoc.createTime?.toDate()];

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

    let latest: Date | null = null;
    for (const raw of candidates) {
        const parsed = parseValidDate(raw);
        if (!parsed) continue;
        const clamped = parsed.getTime() > now.getTime() ? now : parsed;
        if (!latest || clamped.getTime() > latest.getTime()) {
            latest = clamped;
        }
    }

    return { lastActivityAt: latest || now, needsBackfill: true };
}

export const inactiveHouseCleanupCron = onSchedule('every 24 hours', async () => {
    try {
        const now = new Date();
        console.log(`Starting inactiveHouseCleanupCron at ${now.toISOString()}`);

        const housesSnap = await db.collection('houses').get();
        const warningThresholdMs = INACTIVITY_WARNING_DAYS * MS_PER_DAY;
        const deleteWindowMs = INACTIVITY_DELETE_DAYS * MS_PER_DAY;
        const gracePeriodMs = WARNING_BEFORE_DELETION_DAYS * MS_PER_DAY;

        for (const houseDoc of housesSnap.docs) {
            const houseData = houseDoc.data() || {};
            const houseId = houseDoc.id;
            const houseName = houseData.name || 'your house';
            const members = extractMemberEmails(houseData.members);

            const { lastActivityAt, needsBackfill } = await resolveHouseLastActivity(houseDoc, now);
            const warningSentAt = parseValidDate(houseData.inactivityWarningSentAt);
            const scheduledDeletionAt = parseValidDate(houseData.scheduledDeletionAt);

            if (warningSentAt && lastActivityAt.getTime() > warningSentAt.getTime()) {
                await houseDoc.ref.update({
                    lastActivityAt: lastActivityAt.toISOString(),
                    inactivityWarningSentAt: admin.firestore.FieldValue.delete(),
                    scheduledDeletionAt: admin.firestore.FieldValue.delete(),
                });
                const notifsSnap = await db.collection('notifications').where('metadata.houseId', '==', houseId).get();
                const warningDocs = notifsSnap.docs.filter(d => d.data()?.metadata?.warningType === 'inactivity_deletion');
                if (warningDocs.length > 0) {
                    await applyWritesInChunks(warningDocs.map(d => batch => batch.delete(d.ref)));
                }
                continue;
            }

            if (warningSentAt && scheduledDeletionAt) {
                if (now.getTime() >= scheduledDeletionAt.getTime()) {
                    console.log(`Auto-deleting inactive house ${houseId} (${houseName})`);
                    await deleteHouseAndAllData(houseId, members);
                } else if (needsBackfill) {
                    await houseDoc.ref.update({ lastActivityAt: lastActivityAt.toISOString() });
                }
                continue;
            }

            if (now.getTime() - lastActivityAt.getTime() >= warningThresholdMs) {
                const deletionTimestamp = Math.max(
                    lastActivityAt.getTime() + deleteWindowMs,
                    now.getTime() + gracePeriodMs
                );
                const deletionDate = new Date(deletionTimestamp);
                const formattedDate = deletionDate.toLocaleDateString('en-US', {
                    year: 'numeric',
                    month: 'long',
                    day: 'numeric',
                    timeZone: 'UTC',
                });

                await houseDoc.ref.update({
                    lastActivityAt: lastActivityAt.toISOString(),
                    inactivityWarningSentAt: now.toISOString(),
                    scheduledDeletionAt: deletionDate.toISOString(),
                });

                const title = 'House Deletion Warning';
                const message = `You have not used "${houseName}" for a long time. The house and all of its data will be automatically deleted on ${formattedDate}. Please download all expenses documents before deletion.`;

                for (const email of members) {
                    await db.collection('notifications').add({
                        userId: email,
                        type: 'house',
                        title,
                        message,
                        read: false,
                        createdAt: now.toISOString(),
                        metadata: {
                            houseId,
                            warningType: 'inactivity_deletion',
                            scheduledDeletionAt: deletionDate.toISOString(),
                        },
                    });

                    try {
                        const [userDoc, unreadSnap] = await Promise.all([
                            db.collection('users').doc(email).get(),
                            db.collection('notifications').where('userId', '==', email).where('read', '==', false).get(),
                        ]);
                        const fcmToken = userDoc.data()?.fcmToken;
                        if (fcmToken) {
                            await admin.messaging().send({
                                token: fcmToken,
                                data: {
                                    title,
                                    body: message,
                                    icon: 'https://ourtab.vercel.app/icon-192.png',
                                    badge: String(unreadSnap.size),
                                },
                                android: { priority: 'high' },
                                apns: {
                                    payload: {
                                        aps: {
                                            alert: { title, body: message },
                                            badge: unreadSnap.size,
                                            sound: 'default',
                                        },
                                    },
                                },
                                webpush: {
                                    headers: { Urgency: 'high' },
                                    fcmOptions: { link: '/notifications' },
                                },
                            });
                        }
                    } catch (pushErr) {
                        console.error(`Error sending inactivity push to ${email}:`, pushErr);
                    }
                }
            } else if (needsBackfill) {
                await houseDoc.ref.update({ lastActivityAt: lastActivityAt.toISOString() });
            }
        }
    } catch (error) {
        console.error('Error in inactiveHouseCleanupCron:', error);
    }
});
