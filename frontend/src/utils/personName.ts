import type { Employee } from '../types';

/** The person's full name, or `#id` for someone the caller cannot list. */
export const personName = (people: Employee[], id: number): string => {
  const person = people.find((p) => Number(p.id) === id);
  return person ? `${person.firstName} ${person.lastName}` : `#${id}`;
};
