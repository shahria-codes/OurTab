import { NextResponse } from 'next/server';
import { adminDb } from '@/lib/firebaseAdmin';
import { deleteHouseAndAllData } from '@/lib/houseCleanup';

export async function POST(request: Request) {
    try {
        const { houseId, userEmail } = await request.json();

        if (!houseId || !userEmail) {
            return NextResponse.json({ error: 'houseId and userEmail are required' }, { status: 400 });
        }

        const houseRef = adminDb.collection('houses').doc(houseId);
        const houseSnap = await houseRef.get();

        if (!houseSnap.exists) {
            return NextResponse.json({ error: 'House not found' }, { status: 404 });
        }

        const houseData = houseSnap.data()!;
        const deletionRequest = houseData.deletionRequest;

        if (!deletionRequest) {
            return NextResponse.json({ error: 'No pending deletion request' }, { status: 400 });
        }

        const existingApprovals: string[] = deletionRequest.approvals || [];
        if (!existingApprovals.includes(userEmail)) {
            existingApprovals.push(userEmail);
        }

        const allMembers: string[] = houseData.members || [];
        const nonInitiators = allMembers.filter((m: string) => m !== deletionRequest.initiatedBy);
        const allApproved = nonInitiators.every((m: string) => existingApprovals.includes(m));

        if (allApproved) {
            await deleteHouseAndAllData(houseId, allMembers);
            return NextResponse.json({ success: true, deleted: true });
        } else {
            await houseRef.update({ 'deletionRequest.approvals': existingApprovals });
            return NextResponse.json({ success: true, deleted: false });
        }

    } catch (error) {
        console.error('Approve deletion error:', error);
        return NextResponse.json({ error: 'Internal Server Error' }, { status: 500 });
    }
}
