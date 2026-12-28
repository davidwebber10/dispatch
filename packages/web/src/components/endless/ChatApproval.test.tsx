import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { ChatQuestionCard } from './EndlessColumn';
import { NoteCard } from './EndlessMessageRow';
import { useEndless } from '../../stores/endless';
import { api } from '../../api/client';

const note = (ref: string | null, text: string) => ({ i: 5, kind: 'note', text, size: 1, project: null, ref, media: [], createdAt: 1 }) as any;

describe('a tool that waits for approval in Chat', () => {
  beforeEach(() => { vi.restoreAllMocks(); useEndless.setState({ question: { requestId: 'r1', toolName: 'Bash', input: { command: 'rm -rf build' } } }); });
  it('shows the exact call with Allow once and Deny, and Allow once posts the answer', async () => {
    const post = vi.spyOn(api, 'endlessAnswerQuestion').mockResolvedValue(undefined);
    render(<ChatQuestionCard mobile={false} />);
    expect(screen.getByText('Wants to run a command')).toBeInTheDocument();
    expect(screen.getByText('rm -rf build')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Deny' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Allow once' }));
    await waitFor(() => expect(post).toHaveBeenCalledWith({ requestId: 'r1', decision: 'allow' }));
    expect(screen.queryByText('rm -rf build')).toBeNull();
  });
  it('an answer that does not arrive says so', async () => {
    vi.spyOn(api, 'endlessAnswerQuestion').mockRejectedValue(new Error('404'));
    vi.spyOn(api, 'endlessState').mockResolvedValue({ question: null } as any);
    render(<ChatQuestionCard mobile />);
    fireEvent.click(screen.getByRole('button', { name: 'Deny' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/did not reach/);
  });
  it('the rows of the conversation: an approval that was asked for, and a blocked action with its reason', () => {
    const { rerender } = render(<NoteCard m={note('approval', 'Chat waits for your approval. It wants to run a command.\n\nrm -rf build\n\nAnswer on the card in Chat on the Dispatch web page.')} />);
    expect(screen.getByTestId('chat-note-approval')).toHaveTextContent('Chat asked for your approval to run a command.rm -rf build');
    expect(screen.queryByText(/Answer on the card/)).toBeNull();
    rerender(<NoteCard m={note('blocked', 'Auto mode blocked an action: run a command.\n\ngit push --force\n\nReason: [Git Destructive]\n\nTo allow it, tell Chat to do it.')} />);
    expect(screen.getByTestId('chat-note-blocked')).toHaveTextContent('Reason: [Git Destructive]');
    rerender(<NoteCard m={note(null, 'Memories imported')} />);
    expect(screen.getByRole('button', { name: /Imported memories/ })).toBeInTheDocument();
  });
});
