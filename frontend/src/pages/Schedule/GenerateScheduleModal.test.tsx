/**
 * The generate form's stop button: there only while a job can be stopped.
 *
 * @author Luca Ostinelli
 */

import React from 'react';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import GenerateScheduleModal from './GenerateScheduleModal';

const onStop = jest.fn();
const open = (stop: React.ComponentProps<typeof GenerateScheduleModal>['stop']) =>
  render(
    <GenerateScheduleModal
      show
      schedules={[]}
      selectedScheduleId={null}
      isGenerating
      stop={stop}
      generateError={null}
      onSelectSchedule={jest.fn()}
      onClose={jest.fn()}
      onSubmit={jest.fn()}
      onStop={onStop}
    />
  );

it('stops a queued or running generation', async () => {
  open('available');
  await userEvent.click(screen.getByRole('button', { name: 'Stop generation' }));
  expect(onStop).toHaveBeenCalledTimes(1);
});

it('is disabled once asked', () => {
  open('requested');
  expect(screen.getByRole('button', { name: 'Stopping...' })).toBeDisabled();
});

it('is not offered when there is no job to stop', () => {
  open('unavailable');
  expect(screen.queryByRole('button', { name: /stop/i })).not.toBeInTheDocument();
});
