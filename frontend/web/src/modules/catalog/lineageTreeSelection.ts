/** Expansion state is independent of the selected asset and its route. */
type TreeKey = string | number | bigint;
type Branch<K extends TreeKey> = { key: K; children?: readonly Branch<K>[] };

/** Only ancestors of a selection need opening; search opens all real branches. */
export const treeExpansionKeys = <K extends TreeKey>(tree: readonly Branch<K>[], selected: K | undefined, searching: boolean): K[] => {
    const result: K[] = [];
    const visit = (items: readonly Branch<K>[], ancestors: K[]): boolean => {
        for (const item of items) {
            if (searching) {
                if (item.children?.length) {
                    result.push(item.key);
                    visit(item.children, []);
                }
            } else {
                if (item.key === selected) {
                    result.push(...ancestors);
                    return true;
                }
                if (item.children?.length && visit(item.children, [...ancestors, item.key])) return true;
            }
        }
        return false;
    };
    visit(tree, []);
    return result;
};

/** Preserve manually opened branches and the same array when nothing changed. */
export const mergeTreeExpansion = <K extends TreeKey>(previous: K[], required: readonly K[], searching: boolean): K[] => {
    const next = searching ? [...new Set(required)] : [...new Set([...previous, ...required])];
    return next.length === previous.length && next.every((key, i) => key === previous[i]) ? previous : next;
};
