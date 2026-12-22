import { NextRequest, NextResponse } from 'next/server';
import { getDb } from '@/db/client';
import { getMessages, toTranscript } from '@/lib/agent/conversations';

interface RouteContext {
  params: Promise<{ id: string }>;
}

// GET /api/agent/conversations/[id] - Get a conversation's messages
export async function GET(request: NextRequest, context: RouteContext) {
  try {
    const { id } = await context.params;
    const stored = await getMessages(id, getDb());
    return NextResponse.json({ messages: toTranscript(stored) });
  } catch (error) {
    console.error('Error fetching conversation messages:', error);
    return NextResponse.json({ error: 'Failed to fetch conversation messages' }, { status: 500 });
  }
}
