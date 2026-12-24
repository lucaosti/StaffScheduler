/**
 * Server-state hooks for the skills catalogue and the skills people hold
 * (TanStack Query).
 *
 * Every mutation invalidates the whole catalogue key rather than patching the
 * cached row: creating or retiring a skill changes what the *other* rows mean
 * to a reader (which are still offered, which are usable), and a surgical
 * update would leave the list telling a half-true story. An employee's skills
 * sit under the same key because the catalogue counts who holds each skill.
 *
 * @author Luca Ostinelli
 */

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  createSkill,
  deleteSkill,
  getSkills,
  updateSkill,
  Skill,
  SkillFilters,
} from '../services/skillService';
import { getEmployeeSkills, removeEmployeeSkill, saveEmployeeSkill } from '../services/employeeService';
import type { EmployeeSkillInput } from '@staff-scheduler/shared';
import type { EmployeeSkill } from '../types';

const skillKeys = {
  all: ['skills'] as const,
  list: (filters: SkillFilters) => ['skills', filters] as const,
  ofEmployee: (employeeId: number) => ['skills', 'employee', employeeId] as const,
};

export function useSkillsQuery(filters: SkillFilters = {}) {
  return useQuery({
    queryKey: skillKeys.list(filters),
    queryFn: async (): Promise<Skill[]> => (await getSkills(filters)).data ?? [],
  });
}

export function useSkillMutations() {
  const queryClient = useQueryClient();
  const invalidate = () => queryClient.invalidateQueries({ queryKey: skillKeys.all });

  return {
    create: useMutation({
      mutationFn: (body: { name: string; description?: string | null }) => createSkill(body),
      onSuccess: invalidate,
    }),
    update: useMutation({
      mutationFn: ({
        id,
        ...body
      }: { id: number; name?: string; description?: string | null; isActive?: boolean }) =>
        updateSkill(id, body),
      onSuccess: invalidate,
    }),
    remove: useMutation({
      mutationFn: (id: number) => deleteSkill(id),
      onSuccess: invalidate,
    }),
  };
}

export function useEmployeeSkillsQuery(employeeId: number) {
  return useQuery({
    queryKey: skillKeys.ofEmployee(employeeId),
    queryFn: async (): Promise<EmployeeSkill[]> => (await getEmployeeSkills(employeeId)).data ?? [],
  });
}

export function useEmployeeSkillMutations(employeeId: number) {
  const queryClient = useQueryClient();
  // A skill given, renewed or removed also decides who lacks one on a shift.
  const onSuccess = () => {
    queryClient.invalidateQueries({ queryKey: ['assignments'] });
    return queryClient.invalidateQueries({ queryKey: skillKeys.all });
  };

  return {
    save: useMutation({
      mutationFn: (skill: EmployeeSkillInput) => saveEmployeeSkill(employeeId, skill),
      onSuccess,
    }),
    remove: useMutation({
      mutationFn: (skillId: number) => removeEmployeeSkill(employeeId, skillId),
      onSuccess,
    }),
  };
}
