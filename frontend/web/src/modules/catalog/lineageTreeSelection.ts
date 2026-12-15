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

/** Whether a catalog row exists in the current tree, including rows hidden by a collapsed parent. */
export const treeContainsKey = <K extends TreeKey>(tree: readonly Branch<K>[], key: K | undefined): boolean => {
    if (key === undefined) return false;
    const visit = (items: readonly Branch<K>[]): boolean => {
        for (const item of items) {
            if (item.key === key) return true;
            if (item.children?.length && visit(item.children)) return true;
        }
        return false;
    };
    return visit(tree);
};

/** Scroll offset that places a row in the middle of the catalog pane, never above zero. */
export const treeScrollTop = (containerTop: number, containerScrollTop: number, containerHeight: number, nodeTop: number, nodeHeight: number): number =>
    Math.max(0, nodeTop - containerTop + containerScrollTop - containerHeight / 2 + nodeHeight / 2);

/** Preserve manually opened branches and the same array when nothing changed. */
export const mergeTreeExpansion = <K extends TreeKey>(previous: K[], required: readonly K[], searching: boolean): K[] => {
    const next = searching ? [...new Set(required)] : [...new Set([...previous, ...required])];
    return next.length === previous.length && next.every((key, i) => key === previous[i]) ? previous : next;
};
