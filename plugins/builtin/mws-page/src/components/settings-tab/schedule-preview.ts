import type {Translator} from '@mndw/sdk';
import type {ScheduleDefinition} from '../../api/mws-api.service';

const TIME_FORMAT: Intl.DateTimeFormatOptions = {
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
  timeZone: 'UTC',
};

function formatTime(translator: Pick<Translator, 'formatDate'>, hour: string, minute: string): string {
  if (!/^\d{1,2}$/.test(hour) || !/^\d{1,2}$/.test(minute)) {
    return `${hour}:${minute}`;
  }

  const hourValue = Number(hour);
  const minuteValue = Number(minute);

  if (hourValue > 23 || minuteValue > 59) {
    return `${hour}:${minute}`;
  }

  return translator.formatDate(new Date(Date.UTC(2000, 0, 1, hourValue, minuteValue)), TIME_FORMAT);
}

/** Display confirmed schedule values in the active host locale without interpreting unknown DOW syntax. */
export function formatSchedulePreview(
  translator: Pick<Translator, 'formatDate' | 't'>,
  schedule: ScheduleDefinition | null,
): string {
  if (schedule === null) {
    return '';
  }

  return schedule.action.map((action) => {
    const days = action.dow === '*' ? translator.t('settings.schedule-preview.every-day') : action.dow;

    return translator.t(
      'settings.schedule-preview.entry',
      {
        action: translator.t(`settings.schedule-preview.action.${action.action}`),
        time: formatTime(translator, action.hour, action.min),
        days,
      },
    );
  }).join(', ');
}
