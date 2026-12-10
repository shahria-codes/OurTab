import { NextResponse } from 'next/server';
import { processInactiveHouses } from '@/lib/houseCleanup';

async function handleCron(request: Request) {
    const cronSecret = process.env.CRON_SECRET;
    if (cronSecret) {
        const authHeader = request.headers.get('authorization');
        if (authHeader !== `Bearer ${cronSecret}`) {
            return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
        }
    }

    try {
        const summary = await processInactiveHouses();
        return NextResponse.json({ success: true, ...summary });
    } catch (error) {
        console.error('Error processing inactive houses:', error);
        return NextResponse.json({ error: 'Internal Server Error' }, { status: 500 });
    }
}

export async function GET(request: Request) {
    return handleCron(request);
}

export async function POST(request: Request) {
    return handleCron(request);
}
