import { NextResponse } from 'next/server';
import { adminDb } from '@/lib/firebaseAdmin';
import { FieldValue } from 'firebase-admin/firestore';
import { createNotification } from '@/lib/notifications';
import { touchHouseActivity } from '@/lib/houseCleanup';

export async function POST(request: Request) {
    try {
        const body = await request.json();
        let { houseId, email, clientToday } = body;
        if (!houseId || !email) {
            return NextResponse.json({ error: 'HouseId and Email are required' }, { status: 400 });
        }
        email = email.toLowerCase();

        const houseRef = adminDb.collection('houses').doc(houseId);
        const houseSnap = await houseRef.get();

        if (!houseSnap.exists) {
            return NextResponse.json({ error: 'House not found' }, { status: 404 });
        }

        const houseData = houseSnap.data()!;

        // Robust member lookup helper
        const getMemberDetail = (email: string) => {
            let detail = houseData.memberDetails?.[email];
            if (!detail && email.includes('.')) {
                // Check for nested dots version
                const parts = email.split('.');
                let current = houseData.memberDetails;
                for (const part of parts) {
                    current = current?.[part];
                }
                if (current && typeof current === 'object' && ('role' in current || 'rentAmount' in current)) {
                    detail = current;
                }
            }
            return detail;
        };

        const myDetails = getMemberDetail(email);
        const isManager = (myDetails?.role === 'manager') || (houseData.createdBy === email);

        const { FieldPath } = require('firebase-admin/firestore');

        // Helper to check if nested data exists
        const isNested = (obj: any, email: string) => email.includes('.') && !!obj?.[email.split('.')[0]];

        if (isManager) {
            // Auto-approve for manager
            let clientLocalNow: Date;
            if (clientToday) {
                // If clientToday provided, use it as the base (safest for timezones)
                const [cy, cm, cd] = clientToday.split('-').map(Number);
                clientLocalNow = new Date(cy, cm - 1, cd);
            } else {
                clientLocalNow = new Date();
                clientLocalNow.setHours(0, 0, 0, 0); // fallback server local
            }

            const nowHours = new Date(); // still need server time to check window end hour
            const windowEnd = houseData.mealUpdateWindowEnd || '05:00';
            const [endHour, endMin] = windowEnd.split(':').map(Number);
            const todayEnd = new Date(nowHours);
            todayEnd.setHours(endHour, endMin, 0, 0);

            let offFromDate: string;
            if (nowHours <= todayEnd) {
                // Window is open, they turn off for client's today
                offFromDate = `${clientLocalNow.getFullYear()}-${String(clientLocalNow.getMonth() + 1).padStart(2, '0')}-${String(clientLocalNow.getDate()).padStart(2, '0')}`;
            } else {
                // Window closed, they turn off for client's tomorrow
                clientLocalNow.setDate(clientLocalNow.getDate() + 1);
                offFromDate = `${clientLocalNow.getFullYear()}-${String(clientLocalNow.getMonth() + 1).padStart(2, '0')}-${String(clientLocalNow.getDate()).padStart(2, '0')}`;
            }
            const dateObj = new Date(offFromDate);
            const day = dateObj.getDate().toString().padStart(2, '0');
            const month = dateObj.toLocaleString('en-GB', { month: 'short' });
            const year = dateObj.getFullYear();
            const formattedDate = `${day} ${month} ${year}`;

            // Perform updates and aggressive healing in one batch
            const batch = adminDb.batch();

            // 1. Delete nested versions if they exist
            if (isNested(houseData.memberDetails, email)) {
                batch.update(houseRef, { [new FieldPath('memberDetails', ...email.split('.'))]: FieldValue.delete() });
            }
            if (isNested(houseData.mealOffRequests, email)) {
                batch.update(houseRef, { [new FieldPath('mealOffRequests', ...email.split('.'))]: FieldValue.delete() });
            }

            // 2. Set flat literal version + append to mealHistory
            const existingHistory: any[] = houseData.mealHistory?.[email] || [];
            // Remove any unclosed window (safety: shouldn't happen for manager)
            const closedHistory = existingHistory.filter((w: any) => !!w.onFrom);
            batch.set(houseRef, {
                memberDetails: {
                    [email]: {
                        ...myDetails,
                        mealsEnabled: false,
                        offFromDate: offFromDate
                    }
                },
                mealHistory: {
                    [email]: [...closedHistory, { offFrom: offFromDate }]
                },
                // Also clear literal request key just in case
                mealOffRequests: {
                    [email]: FieldValue.delete()
                }
            }, { merge: true });

            await batch.commit();
            await touchHouseActivity(houseId);
            // Silent return for managers - no notification needed for self
            return NextResponse.json({ success: true, autoApproved: true, offFromDate });
        }

        // Idempotency check for regular members
        const currentReq = houseData.mealOffRequests?.[email];
        if (currentReq && currentReq.status === 'pending') {
            return NextResponse.json({ success: true, message: 'Request already pending' });
        }

        // Update the mealOffRequests map for regular members
        const batch = adminDb.batch();
        if (isNested(houseData.mealOffRequests, email)) {
            batch.update(houseRef, { [new FieldPath('mealOffRequests', ...email.split('.'))]: FieldValue.delete() });
        }

        batch.set(houseRef, {
            mealOffRequests: {
                [email]: {
                    requestedAt: new Date().toISOString(),
                    status: 'pending'
                }
            }
        }, { merge: true });

        await batch.commit();
        await touchHouseActivity(houseId);

        // Notify managers
        try {
            const userSnap = await adminDb.collection('users').doc(email).get();
            const userName = userSnap.exists ? (userSnap.data()?.name || email.split('@')[0]) : email.split('@')[0];
            const userPhotoUrl = userSnap.exists ? userSnap.data()?.photoUrl : undefined;

            const members = houseData.members || [];
            const memberDetails = houseData.memberDetails || {};

            const managers = members.filter((m: string) => {
                const normalizedM = m.toLowerCase();
                return normalizedM !== email &&
                    (memberDetails[m]?.role === 'manager' || houseData.createdBy?.toLowerCase() === normalizedM);
            });

            // Calculate potential offDate
            const now = new Date();
            const windowEnd = houseData.mealUpdateWindowEnd || '05:00';
            const [endHour, endMin] = windowEnd.split(':').map(Number);
            const todayEnd = new Date(now);
            todayEnd.setHours(endHour, endMin, 0, 0);

            let potentialOffDate: string;
            if (now <= todayEnd) {
                potentialOffDate = now.toISOString().split('T')[0];
            } else {
                const tomorrow = new Date(now);
                tomorrow.setDate(tomorrow.getDate() + 1);
                potentialOffDate = tomorrow.toISOString().split('T')[0];
            }
            const dateObj2 = new Date(potentialOffDate);
            const d = dateObj2.getDate().toString().padStart(2, '0');
            const mMonth = dateObj2.toLocaleString('en-GB', { month: 'short' });
            const yYear = dateObj2.getFullYear();
            const formattedDate = `${d} ${mMonth} ${yYear}`;

            const notifications = managers.map((m: string) =>
                createNotification({
                    userId: m,
                    type: 'house',
                    message: `${userName} has requested to turn off meals. Meals will stop from ${formattedDate}.`,
                    senderName: userName,
                    senderPhotoUrl: userPhotoUrl,
                    actionType: 'approve_meal_off',
                    metadata: { houseId, senderEmail: email }
                })
            );
            await Promise.all(notifications);
        } catch (err) {
            console.error('Error notifying managers of meal off request:', err);
        }

        return NextResponse.json({ success: true });
    } catch (error) {
        console.error('Error requesting meal off:', error);
        return NextResponse.json({ error: 'Internal Server Error' }, { status: 500 });
    }
}
