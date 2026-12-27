export interface MachineInstallationInput {
  machineNumber: string;
  machineType: string;
  model: string;
  pricePerGame: string;
  counterDivisor: string;
  locationId: number;
  address: string | null;
  startedAt: string;
  initialGameCounter: number;
  initialPrizeCounter: number;
}

interface Assignments {
  classifierId?: number;
  toySetId?: number;
  terminalId?: number;
  monthlyRent?: string;
}

type Post = (path: string, body: unknown) => Promise<unknown>;

/** Resume after the last confirmed operation instead of installing the machine twice. */
export function createMachineInstallation(post: Post, input: MachineInstallationInput, assignments: Assignments) {
  const steps = [{ label: 'установка аппарата', run: () => post('/api/machines/install', input) }];
  if (assignments.classifierId) {
    steps.push({
      label: 'назначение района',
      run: () => post(`/api/classifiers/${assignments.classifierId}/machines`, { machineNumber: input.machineNumber }),
    });
  }
  if (assignments.toySetId) {
    steps.push({
      label: 'назначение набора игрушек',
      run: () => post(`/api/machines/${encodeURIComponent(input.machineNumber)}/toy-set`, { setId: assignments.toySetId }),
    });
  }
  if (assignments.terminalId) {
    steps.push({
      label: 'привязка терминала',
      run: () => post('/api/terminals/bind', {
        terminalId: assignments.terminalId, machineNumber: input.machineNumber, startedAt: input.startedAt,
      }),
    });
  }
  if (assignments.monthlyRent) {
    steps.push({
      label: 'сохранение аренды',
      run: () => post(`/api/locations/${input.locationId}/rent`, { monthlyAmount: assignments.monthlyRent }),
    });
  }
  let next = 0;
  return {
    get installed() { return next > 0; },
    get nextStepLabel() { return steps[next]?.label; },
    async run() {
      while (next < steps.length) {
        await steps[next].run();
        next += 1;
      }
    },
  };
}
