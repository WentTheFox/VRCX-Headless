import { describe, expect, test } from 'vitest';
import { nextTick } from 'vue';
import { toast } from 'vue-sonner';

async function flush() {
    await nextTick();
    await nextTick();
    await nextTick();
}

describe('useToastHistory', () => {
    test('records toasts shown before and after it starts, updates in place, and clears', async () => {
        toast.error('before start');

        const { useToastHistory } = await import('../useToastHistory.js');
        const { entries, unseenCount, markSeen, clear } = useToastHistory();

        expect(entries.value.map((e) => [e.type, e.title])).toEqual([['error', 'before start']]);

        const id = toast.loading('saving');
        await flush();
        expect(entries.value[0]).toMatchObject({ type: 'loading', title: 'saving' });

        toast.success('saved', { id, description: () => 'all done' });
        await flush();
        expect(entries.value).toHaveLength(2);
        expect(entries.value[0]).toMatchObject({ type: 'success', title: 'saved', description: 'all done' });

        expect(unseenCount.value).toBe(2);
        markSeen();
        expect(unseenCount.value).toBe(0);

        clear();
        expect(entries.value).toEqual([]);
    });
});
