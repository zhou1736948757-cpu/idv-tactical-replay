import registry from '../../../shared/game-data/character-pids.json';
import { TAC_ROLES } from './roles';

interface PidEntry {
  pid: number;
  camp: 1 | 2;
  verified: boolean;
  roleKey: string | null;
  nameZh: string | null;
  portrait?: string | null;
  mobilitySkill?: string;
  mobilitySavingSeconds?: number;
}

export function replayCharacter(pid: number | null | undefined, camp: 1 | 2) {
  const table = (camp === 1 ? registry.hunters : registry.survivors) as Record<string, PidEntry | undefined>;
  const entry = pid == null ? undefined : table[pid];
  if (!entry?.verified || entry.pid !== pid || entry.camp !== camp || !entry.nameZh || !entry.roleKey) return null;
  const role = TAC_ROLES[entry.roleKey];
  if (role?.camp !== (camp === 1 ? 'hunter' : 'survivor')) return null;
  return { ...entry, nameZh: entry.nameZh, role };
}
