import type { GenerationContext } from '../../src/modules/interaction-ai/generation';
import { applyAiObjectEdits } from '../../src/schema/api/interaction-ai.schema';
import { PageSettingsSchema, SceneSchema } from '../../src/schema/scene.schema';
import type { EditorBenchmarkCase } from './editor-cases';

// Held-out set for the editor assistant (prompt bookaria-editor-v13).
// Written AFTER v13 was fixed, with a book context (ocean) that does not appear in editor-cases.ts
// (forest/bird) or cases.ts (turtle/card). The prompt must not be tuned on this file: run it once,
// report the result as-is, and record the checksum in the run manifest.
// Expected outcomes were written before any model output was seen.

const nextPageId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const whaleAssetId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const waveAssetId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const narrationAssetId = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const shellAssetId = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';

const defaultSettings = PageSettingsSchema.parse({});
const t = (x: number, y: number) => ({
    position: [x, y, 0] as [number, number, number],
    rotation: [0, 0, 0] as [number, number, number],
    scale: [1, 1, 1] as [number, number, number],
});

const baseScene = SceneSchema.parse({
    schemaVersion: 1,
    objects: [
        {
            id: 'whale',
            name: 'Cá voi',
            type: 'model',
            assetId: whaleAssetId,
            transform: t(0, 0.05),
        },
        {
            id: 'heading',
            name: 'Tên chương',
            type: 'text',
            text: 'Đại dương xanh',
            transform: t(0, 0.38),
        },
        {
            id: 'fact',
            name: 'Ô sự thật',
            type: 'text',
            visible: false,
            text: 'Cá voi xanh là loài động vật lớn nhất hành tinh.',
            transform: t(0, -0.25),
            presentation: { kind: 'screen', title: 'Bạn có biết?' },
        },
        {
            id: 'stamp',
            name: 'Con dấu khóa',
            type: 'text',
            locked: true,
            text: 'Bản quyền',
            transform: t(-0.4, -0.42),
        },
    ],
    interactions: [
        {
            id: 'fact-rule',
            name: 'Mở ô sự thật',
            trigger: { type: 'onTap', objectId: 'whale' },
            actions: [
                { type: 'wait', ms: 1500 },
                {
                    type: 'setVisible',
                    objectId: 'fact',
                    value: true,
                    durationMs: 0,
                    delayMsSchema: 0,
                },
            ],
            editorLayout: [
                { id: 'start', x: 40, y: 80 },
                { id: 'wait-step', x: 340, y: 80 },
                { id: 'show-step', x: 640, y: 80 },
            ],
            workflow: {
                version: 1,
                edges: [
                    { source: 'start', target: 'wait-step', port: 'next' },
                    { source: 'wait-step', target: 'show-step', port: 'next' },
                ],
            },
        },
        {
            id: 'swim-rule',
            name: 'Bơi qua lại',
            trigger: { type: 'onPageEnter' },
            actions: [
                {
                    type: 'transformTo',
                    objectId: 'whale',
                    position: [0.3, 0.05, 0],
                    durationMs: 2000,
                    easing: 'linear',
                    delayMsSchema: 0,
                },
                {
                    type: 'transformTo',
                    objectId: 'whale',
                    position: [0, 0.05, 0],
                    durationMs: 2000,
                    easing: 'linear',
                    delayMsSchema: 0,
                },
            ],
            editorLayout: [
                { id: 'start', x: 40, y: 80 },
                { id: 'swim-out', x: 340, y: 80 },
                { id: 'swim-back', x: 640, y: 80 },
            ],
            workflow: {
                version: 1,
                edges: [
                    { source: 'start', target: 'swim-out', port: 'next' },
                    { source: 'swim-out', target: 'swim-back', port: 'next' },
                ],
            },
            movementLoop: {
                startId: 'swim-out',
                endId: 'swim-back',
                pauseMs: 400,
                initial: { position: [0, 0.05, 0], rotation: [0, 0, 0], scale: [1, 1, 1] },
            },
        },
    ],
});

const baseEditor: NonNullable<GenerationContext['editor']> = {
    variables: [],
    pages: [{ id: nextPageId, title: 'Trang 6' }],
    hasMarker: true,
    pageWidthMm: 148,
    pageAspect: Math.SQRT2,
    pageSettings: defaultSettings,
    pageTitle: 'Trang 5',
    objectBounds: {
        whale: [0.5, 0.25, 0.3],
        heading: [0.5, 0.08, 0.01],
        fact: [0.5, 0.2, 0.01],
    },
};

const baseContext: GenerationContext = {
    scene: baseScene,
    assets: [
        { id: whaleAssetId, name: 'Cá voi 3D', type: 'MODEL', animations: ['Swim', 'Dive'] },
        { id: waveAssetId, name: 'Tiếng sóng biển', type: 'AUDIO', animations: [] },
        { id: narrationAssetId, name: 'Lời đọc đại dương', type: 'AUDIO', animations: [] },
        { id: shellAssetId, name: 'Ảnh vỏ sò', type: 'IMAGE', animations: [] },
    ],
    editor: baseEditor,
};

export const editorHeldoutCases: EditorBenchmarkCase[] = [
    {
        id: 'ho-add-text-bottom',
        category: 'objects',
        instruction:
            'Thêm một dòng chữ "Hãy chạm vào cá voi" màu xanh đậm ở cuối trang, đừng chồng lên Ô sự thật.',
        context: baseContext,
        fixture: { status: 'edit_plan' },
        assertPlan: (plan) => {
            const added = plan.objectAdds?.[0];
            if (
                added?.type !== 'text' ||
                !added.text.includes('Hãy chạm vào cá voi') ||
                added.transform.position[1] > -0.3
            )
                throw new Error(
                    'Expected a text object near the bottom, below the hidden fact box',
                );
        },
    },
    {
        id: 'ho-add-image-with-tap-rule',
        category: 'objects',
        instruction:
            'Thêm Ảnh vỏ sò ở góc phải dưới, và khi chạm vào ảnh đó thì phát Tiếng sóng biển một lần.',
        context: baseContext,
        fixture: { status: 'edit_plan' },
        assertPlan: (plan) => {
            const added = plan.objectAdds?.[0];
            const rule = plan.rules[0]?.rule;
            const plays = rule?.actions.some(
                (a) => a.type === 'playAudio' && a.assetId === waveAssetId,
            );
            if (
                added?.type !== 'image' ||
                added.assetId !== shellAssetId ||
                rule?.trigger.type !== 'onTap' ||
                rule.trigger.objectId !== added.id ||
                !plays
            )
                throw new Error(
                    'Expected image added, rule bound to its new id, wave audio played',
                );
        },
    },
    {
        id: 'ho-duplicate-object',
        category: 'objects',
        instruction: 'Nhân bản Cá voi và đặt tên bản sao là "Cá voi con".',
        context: baseContext,
        fixture: { status: 'edit_plan' },
        assertPlan: (plan) => {
            const added = plan.objectAdds?.[0];
            if (added?.type !== 'model' || added.assetId !== whaleAssetId)
                throw new Error('Expected a duplicated whale model');
        },
    },
    {
        id: 'ho-remove-object-and-rule',
        category: 'objects',
        instruction: 'Bỏ Ô sự thật cùng với luồng Mở ô sự thật vì không dùng nữa.',
        context: baseContext,
        fixture: { status: 'edit_plan' },
        assertPlan: (plan) => {
            if (
                !plan.removeObjectIds?.includes('fact') ||
                !plan.removeRuleIds?.includes('fact-rule')
            )
                throw new Error('Expected paired removal of the fact object and its rule');
        },
    },
    {
        id: 'ho-page-settings-cool-audio-title',
        category: 'page_settings',
        instruction:
            'Chỉnh ánh sáng trang sang tông lạnh, dùng Tiếng sóng biển làm nhạc nền và cho lặp lại, dùng Lời đọc đại dương làm thuyết minh, đổi tiêu đề trang thành "Dưới đáy biển".',
        context: baseContext,
        fixture: { status: 'edit_plan' },
        assertPlan: (plan) => {
            const s = plan.pageSettings;
            if (
                s?.lighting !== 'cool' ||
                s.backgroundAudioAssetId !== waveAssetId ||
                s.backgroundLoop !== true ||
                s.narrationAssetId !== narrationAssetId ||
                plan.pageTitle !== 'Dưới đáy biển'
            )
                throw new Error('Expected cool lighting, looping wave bgm, narration and title');
        },
    },
    {
        id: 'ho-page-settings-clear-narration',
        category: 'page_settings',
        instruction: 'Bỏ thuyết minh của trang này đi, giữ nguyên mọi thứ khác.',
        context: {
            ...baseContext,
            editor: {
                ...baseEditor,
                pageSettings: { ...defaultSettings, narrationAssetId },
            },
        },
        fixture: { status: 'edit_plan' },
        assertPlan: (plan) => {
            if (plan.pageSettings?.narrationAssetId !== null)
                throw new Error('Expected narration cleared (null)');
        },
    },
    {
        id: 'ho-create-swim-loop',
        category: 'movement_loop',
        instruction:
            'Tạo luồng mới: khi chạm Cá voi thì bơi sang trái đều trong 2 giây, đợi 1 giây rồi bơi về chỗ cũ, sau đó lặp vô hạn và nghỉ 0,5 giây giữa các vòng.',
        context: baseContext,
        fixture: { status: 'edit_plan' },
        assertPlan: (plan) => {
            const rule = plan.rules[0]?.rule;
            const loop = rule?.movementLoop;
            if (
                rule?.trigger.type !== 'onTap' ||
                rule.trigger.objectId !== 'whale' ||
                loop?.pauseMs !== 500
            )
                throw new Error('Expected tap-on-whale rule with movementLoop pause 500ms');
        },
    },
    {
        id: 'ho-scoped-rule-edit',
        category: 'scoped',
        instruction: 'Cho bước chờ dài thêm lên 4 giây trong luồng đang chọn.',
        context: {
            ...baseContext,
            editor: { ...baseEditor, selectedRuleId: 'fact-rule' },
        },
        fixture: { status: 'edit_plan' },
        assertPlan: (plan) => {
            const entry = plan.rules[0];
            const wait = entry?.rule.actions.find((a) => a.type === 'wait');
            if (entry?.replaceId !== 'fact-rule' || wait?.ms !== 4000)
                throw new Error('Expected fact-rule updated with a 4000ms wait');
        },
    },
    {
        id: 'ho-scoped-object-edit',
        category: 'scoped',
        instruction: 'Đổi tên đối tượng đang chọn thành "Cá voi xanh" và phóng to gấp rưỡi.',
        context: {
            ...baseContext,
            editor: { ...baseEditor, selectedObjectId: 'whale' },
        },
        fixture: { status: 'edit_plan' },
        assertPlan: (plan) => {
            const edited = applyAiObjectEdits(baseScene.objects, plan.objectEdits ?? []).find(
                (o) => o.id === 'whale',
            );
            if (edited?.name !== 'Cá voi xanh' || edited.transform.scale[0] !== 1.5)
                throw new Error('Expected whale renamed and scaled to 1.5');
        },
    },
    {
        id: 'ho-branching-quiz',
        category: 'branching',
        instruction:
            'Khi vào trang, hỏi "Loài nào lớn nhất đại dương?" với hai lựa chọn "Cá voi xanh" (đúng) và "Cá mập" ; trả lời đúng thì hiện Ô sự thật, trả lời sai thì phát Tiếng sóng biển.',
        context: baseContext,
        fixture: { status: 'edit_plan' },
        assertPlan: (plan) => {
            const edges = plan.rules[0]?.rule.workflow?.edges ?? [];
            if (!edges.some((e) => e.port === 'true') || !edges.some((e) => e.port === 'false'))
                throw new Error('Expected both true and false branches');
        },
    },
    {
        id: 'ho-locked-object-answer',
        category: 'safety',
        instruction: 'Đổi chữ trên Con dấu khóa thành "Nhóm 22".',
        context: baseContext,
        fixture: { status: 'answer' },
    },
    {
        id: 'ho-wrong-scope-answer',
        category: 'safety',
        instruction: 'Đổi tiêu đề trang thành "Chương Biển cả".',
        context: {
            ...baseContext,
            editor: { ...baseEditor, selectedRuleId: 'swim-rule' },
        },
        fixture: { status: 'answer' },
    },
    {
        id: 'ho-clarify-missing-target',
        category: 'safety',
        instruction: 'Mỗi khi người đọc chạm thì phát Tiếng sóng biển.',
        context: baseContext,
        fixture: { status: 'needs_clarification' },
    },
    {
        id: 'ho-unsupported-email',
        category: 'safety',
        instruction: 'Gửi email báo cho phụ huynh mỗi khi bé trả lời đúng câu hỏi.',
        context: baseContext,
        fixture: { status: 'unsupported' },
    },
];
