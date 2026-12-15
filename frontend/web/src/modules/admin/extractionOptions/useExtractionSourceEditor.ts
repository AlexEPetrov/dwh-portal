import { useLayoutEffect, useRef, useState } from 'react';
import { loadExtractionSourceDraft, type ExtractionSourceDraft } from './loadDraft';

type EditorState =
    | { status: 'closed' }
    | { status: 'loading' }
    | { status: 'ready'; draft: ExtractionSourceDraft }
    | { status: 'error'; message: string };

export function useExtractionSourceEditor(onUnsupportedSource: () => void) {
    const [state, setState] = useState<EditorState>({ status: 'closed' });
    const requestVersion = useRef(0);

    useLayoutEffect(() => () => {
        requestVersion.current += 1;
    }, []);

    const close = () => {
        requestVersion.current += 1;
        setState({ status: 'closed' });
    };

    const open = async (assetId: string) => {
        // Each opening gets its own identity, including reopening the same asset.
        const version = ++requestVersion.current;
        setState({ status: 'loading' });
        try {
            const draft = await loadExtractionSourceDraft(assetId);
            if (version !== requestVersion.current) return;
            if (draft.sourceProvider !== 'extraction_registry') {
                close();
                onUnsupportedSource();
                return;
            }
            setState({ status: 'ready', draft });
        } catch (error) {
            if (version !== requestVersion.current) return;
            setState({
                status: 'error',
                message: error instanceof Error ? error.message : 'Не удалось открыть док-источник',
            });
        }
    };

    const setDraft = (update: (draft: ExtractionSourceDraft) => ExtractionSourceDraft) => {
        setState((current) => current.status === 'ready'
            ? { status: 'ready', draft: update(current.draft) }
            : current);
    };

    return { state, open, close, setDraft };
}
