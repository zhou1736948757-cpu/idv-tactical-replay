<script setup lang="ts">
import { computed, ref, watch, onBeforeUnmount } from 'vue';
import { samplePlayerAtTime, type Replay2DPayload } from '@idv/replay-renderer';
import { formatClock, pidLabel } from '@/lib/format';
import type { ReplayLinkResult } from '@/tactical/replay-link';
import { loadNavMesh3D } from '@/tactical/scene3d/load-nav3d';
import { resolveScene3DId } from '@/tactical/scene3d/calibration3d';
import {
  CHAIR_FACTORS, measureReplay, REPLAY_MEASUREMENT_DEFAULTS,
  type ReplayMeasurement, type ReplayMeasurementKind, type ReplayMeasurementParams,
} from '@/tactical/replay-measurements';
import type { Vec3Point } from '@/tactical/scene3d/nav3d';

const props = defineProps<{
  replay: Replay2DPayload;
  link: ReplayLinkResult | null;
  t: number;
  selectedUid: number | null;
  selectedChairUid: number | null;
}>();
const emit = defineEmits<{ display: [path: Vec3Point[], point: Vec3Point | undefined] }>();
const buttons: Array<[ReplayMeasurementKind, string]> = [
  ['tide', '搏命倒地点'], ['rescue', '上挂救援'], ['cipher', '监管赶机'], ['chair', '挂椅收益'],
];
const factors = Object.keys(CHAIR_FACTORS) as Array<keyof typeof CHAIR_FACTORS>;
const fields = {
  tideSeconds: '搏命预算（秒）', survivorSpeedMps: '求生默认移速（m/s）', hunterSpeedMps: '监管默认移速（m/s）',
  chairFullSeconds: '挂椅默认时长（秒）', rescueInteractionSeconds: '救援交互（秒）',
  decodePctPerSecond: '单人破译（%/秒）', additionalDecoderMultiplier: '额外修机者系数',
  vaultPenaltySeconds: '翻越耗时（秒）', controlRadiusM: '控机半径（m）',
  rescueInterceptRadiusM: '外围距离尺度（m）', gateDistanceScaleM: '大门距离尺度（m）',
} as const;
const keys = Object.keys(fields) as Array<keyof typeof fields>;
const mayBeZero = new Set(['rescueInteractionSeconds', 'additionalDecoderMultiplier', 'vaultPenaltySeconds']);
const params = ref<ReplayMeasurementParams>({
  ...REPLAY_MEASUREMENT_DEFAULTS, chairWeights: { ...REPLAY_MEASUREMENT_DEFAULTS.chairWeights },
});
const manualSurvivor = ref<number | null>(null);
const manualChair = ref<number | null>(null);
const mobility = ref(false);
const manualMobilitySeconds = ref(0);
const output = ref<ReplayMeasurement | null>(null);
const highlighted = ref<number | null>(null);
const error = ref('');
const busy = ref(false);
let request = 0;
const survivors = computed(() => props.replay.players.filter(p => {
  if (p.camp !== 2) return false;
  const sample = samplePlayerAtTime(props.replay.trajectories[p.uid], props.t);
  return sample !== null && sample.fearState < 2;
}));
const survivor = computed(() => survivors.value.find(p => p.uid === (manualSurvivor.value ?? props.selectedUid))?.uid
  ?? survivors.value[0]?.uid ?? null);

function clear() {
  request++;
  busy.value = false;
  output.value = null;
  error.value = '';
  highlighted.value = null;
  emit('display', [], undefined);
}
watch(() => props.replay, () => {
  manualSurvivor.value = null;
  manualChair.value = null;
  clear();
});
watch(() => props.selectedChairUid, uid => { manualChair.value = uid; }, { immediate: true });
onBeforeUnmount(clear);

function show(row: ReplayMeasurement['rows'][number]) {
  highlighted.value = row.id;
  emit('display', row.path ?? [], row.point);
}

async function run(kind: ReplayMeasurementKind) {
  clear();
  const current = request;
  const { replay, link, t } = props;
  if (!link) { error.value = '当前录像缺少可靠地图配准，无法生成导航测算。'; return; }
  const p = { ...params.value, chairWeights: { ...params.value.chairWeights } };
  if (keys.some(key => !Number.isFinite(p[key]) || p[key] < (mayBeZero.has(key) ? 0 : 0.01))
    || factors.some(key => !Number.isFinite(p.chairWeights[key]) || p.chairWeights[key] < 0)
    || !Number.isFinite(manualMobilitySeconds.value) || manualMobilitySeconds.value < 0) {
    error.value = '请填写有效的测算参数。';
    return;
  }
  const options = {
    survivorUid: survivor.value, chairUid: manualChair.value, mobility: mobility.value,
    manualMobilitySeconds: manualMobilitySeconds.value,
  };
  busy.value = true;
  try {
    const scene = resolveScene3DId(link.mapId, replay.match.scene_id === 31);
    const mesh = await loadNavMesh3D(scene);
    if (current !== request) return;
    output.value = measureReplay(replay, link, mesh, t, kind, p, options);
    const first = output.value.rows.find(row => row.point);
    if (first) show(first);
  } catch (cause) {
    if (current === request) error.value = cause instanceof Error ? cause.message : '测算失败';
  } finally {
    if (current === request) busy.value = false;
  }
}
</script>

<template>
  <section class="card dark fr cut replay-measurements" data-test="replay-measurements">
    <h3>实况一键测算</h3>
    <div class="measurement-buttons">
      <button v-for="[kind, label] in buttons" :key="kind" type="button" class="gbtn fr cut sm"
        :data-measure="kind" :aria-pressed="output?.kind === kind" :disabled="busy" @click="run(kind)">
        {{ label }}
      </button>
    </div>
    <label>求生者
      <select v-model="manualSurvivor">
        <option :value="null">跟随选中角色或首位可移动求生者</option>
        <option v-for="p in survivors" :key="p.uid" :value="p.uid">{{ p.player_name }} · {{ pidLabel(p.pid, 2) }}</option>
      </select>
    </label>
    <label>救援目标
      <select v-model="manualChair">
        <option :value="null">自动选当前上挂椅</option>
        <option v-for="c in replay.entities.chairs" :key="c.uid" :value="c.uid">椅 #{{ c.uid }} · {{ c.floor }}</option>
      </select>
    </label>
    <details>
      <summary>位移、公式与权重</summary>
      <label><input v-model="mobility" type="checkbox" /> 救援计入位移折算</label>
      <label v-if="mobility">所选求生者预计节省（秒）
        <input v-model.number="manualMobilitySeconds" type="number" min="0" step="0.1" />
      </label>
      <label v-for="key in keys" :key="key">{{ fields[key] }}
        <input v-model.number="params[key]" type="number" :min="mayBeZero.has(key) ? 0 : 0.01" step="any" />
      </label>
      <label v-for="key in factors" :key="key">{{ CHAIR_FACTORS[key] }}权重
        <input v-model.number="params.chairWeights[key]" type="number" min="0" step="any" />
      </label>
    </details>
    <p v-if="busy" role="status">计算中…</p>
    <p v-if="error" role="alert">{{ error }}</p>
    <div v-if="output" data-test="replay-measurement-result">
      <p><strong>{{ formatClock(output.time, true) }}</strong> · {{ output.message }}</p>
      <ol v-if="output.rows.length">
        <li v-for="row in output.rows" :key="row.id">
          <button v-if="row.point" type="button" class="gbtn fr cut sm" :aria-pressed="highlighted === row.id" @click="show(row)">{{ row.label }}</button>
          <strong v-else>{{ row.label }}</strong>
          <span>{{ row.detail }}</span>
        </li>
      </ol>
      <button class="gbtn fr cut sm" type="button" @click="clear">清除测算</button>
    </div>
  </section>
</template>

<style scoped>
.replay-measurements { display: grid; gap: .55rem; }
.measurement-buttons { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: .4rem; }
.replay-measurements label { display: flex; gap: .5rem; align-items: center; justify-content: space-between; margin-top: .35rem; }
.replay-measurements select { width: 65%; }
.replay-measurements input[type="number"] { width: 4.5em; }
.replay-measurements :is(select, input[type="number"]) { color: inherit; background: #29221d; border: 1px solid #826d50; }
.replay-measurements summary { cursor: pointer; }
.replay-measurements p { margin: .3rem 0; }
.replay-measurements ol { padding-left: 1.5rem; max-height: 18rem; overflow: auto; }
.replay-measurements li { margin-bottom: .5rem; }
.replay-measurements li span { display: block; }
</style>
