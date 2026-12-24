/** A moment as an iCalendar DATE-TIME in UTC, for example `20260730T080000Z`. */
export const icsMoment = (moment: Date): string => moment.toISOString().replace(/[-:]|\.\d{3}/g, '');
