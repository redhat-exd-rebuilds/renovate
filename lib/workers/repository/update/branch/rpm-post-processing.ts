import is, { isString } from '@sindresorhus/is';
import { logger } from '../../../../logger/index.ts';
import { RedHatRPMLockfile } from '../../../../modules/manager/rpm-lockfile/schema.ts';
import type {
  PackageDependency,
  UpdateArtifactsResult,
} from '../../../../modules/manager/types.ts';
import { coerceArray } from '../../../../util/array.ts';
import * as p from '../../../../util/promises.ts';
import { regEx } from '../../../../util/regex.ts';
import { severityOrder } from '../../../../util/vulnerability/utils.ts';
import { parseSingleYaml } from '../../../../util/yaml.ts';
import type { BranchConfig, BranchUpgradeConfig } from '../../../types.ts';
import type {
  DependencyVulnerabilities,
  Vulnerability,
} from '../../process/types.ts';
import { getPrUpdatesTable } from '../pr/body/updates-table.ts';
import { RpmVulnerabilities } from './rpm-vulnerabilities.ts';

export async function postProcessRPMs(
  result: UpdateArtifactsResult[] | null,
  config: BranchConfig,
): Promise<UpdateArtifactsResult[] | null> {
  logger.debug('RPM lockfile maintenance post-processing');
  const upgrade = getUpgrade(result, config);
  if (result === null) {
    logger.debug('No RPM updates have been proposed');
    return null;
  }

  const packages = parseLockfilePackages(result);
  if (packages.length === 0) {
    logger.warn('No RPM packages could be parsed');
    return null;
  }

  // skipping the rest of the logic if it's not a vulnerability alert
  if (!config.isVulnerabilityAlert) {
    createUpdatesTable(config, upgrade, packages);
    return result;
  }

  const rpmVulnerabilities = await RpmVulnerabilities.create();
  const vulnerabilities = await createVulnerabilities(
    packages,
    rpmVulnerabilities,
  );
  logger.debug(`Found ${vulnerabilities.length} vulnerabilities`);

  if (vulnerabilities.length === 0) {
    logger.debug('No RPM vulnerabilities found');
    return null;
  }

  createUpdatesTable(config, upgrade, packages);

  applyVulnerabilityPRNotes(
    vulnerabilities,
    config,
    upgrade,
    rpmVulnerabilities,
  );

  determineSeverityAutomerge(
    vulnerabilities,
    config,
    upgrade,
    rpmVulnerabilities,
  );

  return result;
}

export function getUpgrade(
  result: UpdateArtifactsResult[] | null,
  config: BranchConfig,
): BranchUpgradeConfig {
  if (result === null) {
    logger.warn('No result provided, returning first upgrade');
    return config.upgrades[0];
  }
  const matchingUpgrades: BranchUpgradeConfig[] = [];
  for (const res of result) {
    if (res?.file?.type === 'addition') {
      const path = res.file.path;

      for (const upgrade of config.upgrades) {
        if (upgrade.lockFiles?.includes(path)) {
          matchingUpgrades.push(upgrade);
        }
      }
    }
  }

  const uniqueUpgrades = Array.from(
    new Map(
      matchingUpgrades.map((upgrade) => [upgrade.packageFile, upgrade]),
    ).values(),
  );
  if (uniqueUpgrades.length > 1) {
    logger.warn(
      { count: uniqueUpgrades.length },
      'Found multiple matching upgrades, returning first one',
    );
    return uniqueUpgrades[0];
  }
  if (uniqueUpgrades.length === 0) {
    logger.warn('No matching upgrades found, returning first upgrade');
    return config.upgrades[0];
  }

  return uniqueUpgrades[0];
}

export function parseLockfilePackages(
  results: UpdateArtifactsResult[],
): PackageDependency[] {
  const oldPackages = new Map<string, PackageDependency>();
  const newPackages = new Map<string, PackageDependency>();
  for (const result of results) {
    if (result?.file?.type !== 'addition') {
      continue;
    }
    const oldLockFileContent = result.file.previousContents;
    const newLockFileContent = result.file.contents;

    if (isString(oldLockFileContent) && isString(newLockFileContent)) {
      try {
        const oldLockFile = parseSingleYaml(oldLockFileContent, {
          customSchema: RedHatRPMLockfile,
        });
        const newLockFile = parseSingleYaml(newLockFileContent, {
          customSchema: RedHatRPMLockfile,
        });
        for (const arch of oldLockFile.arches) {
          for (const dependency of arch.packages) {
            const key = `${arch.arch}-${dependency.name}`;
            oldPackages.set(key, {
              depName: dependency.name,
              packageName: dependency.name,
              currentValue: dependency.evr,
              currentVersion: dependency.evr,
              versioning: 'rpm',
              datasource: 'rpm-lockfile',
            });
          }
        }

        for (const arch of newLockFile.arches) {
          for (const dependency of arch.packages) {
            const key = `${arch.arch}-${dependency.name}`;
            newPackages.set(key, {
              depName: dependency.name,
              packageName: dependency.name,
              currentValue: dependency.evr,
              currentVersion: dependency.evr,
              versioning: 'rpm',
              datasource: 'rpm-lockfile',
            });
          }
        }
        // Add new versions from the new lockfile
        for (const [key, oldPackage] of oldPackages.entries()) {
          const newPackage = newPackages.get(key);
          if (newPackage) {
            oldPackage.newValue = newPackage.currentVersion;
            oldPackage.newVersion = newPackage.currentVersion;
          }
        }
      } catch {
        logger.debug(`Error parsing lockfile: ${result.file.path}`);
      }
    }
  }
  // include only packages where the version has changed
  const updatedPackages = Array.from(oldPackages.values()).filter(
    (pkg) => pkg.newVersion && pkg.currentVersion !== pkg.newVersion,
  );

  return updatedPackages;
}

export function createUpdatesTable(
  config: BranchConfig,
  upgrade: BranchUpgradeConfig,
  packages: PackageDependency[],
): void {
  if (packages.length === 0) {
    return;
  }

  const upgrades: BranchUpgradeConfig[] = packages
    .filter(
      (pkg) =>
        pkg.currentVersion &&
        pkg.newVersion &&
        pkg.currentVersion !== pkg.newVersion,
    )
    .map((pkg) => ({
      manager: 'rpm-lockfile',
      branchName: config.branchName,

      depName: pkg.depName!,
      depNameLinked: pkg.depName!,

      displayFrom: pkg.currentVersion!,
      displayTo: pkg.newVersion!,

      prBodyDefinitions: {
        Package: '{{{depNameLinked}}}',
        Change: '`{{{displayFrom}}}` -> `{{{displayTo}}}`',
      },
    }));

  if (upgrades.length === 0) {
    return;
  }

  const dummyBranchConfig: BranchConfig = {
    manager: config.manager,
    branchName: config.branchName,
    baseBranch: config.baseBranch,

    prBodyColumns: ['Package', 'Change'],

    upgrades,
  };

  let tableMarkdown = `File ${upgrade.packageFile}:\n\n`;
  tableMarkdown += getPrUpdatesTable(dummyBranchConfig);
  tableMarkdown = tableMarkdown.replace(
    regEx(/\n\nThis PR contains the following updates:\n\n/),
    '',
  );

  if (!config.prHeader?.includes('This PR contains the following updates:')) {
    config.prHeader = 'This PR contains the following updates:';
  }
  config.prHeader += `\n\n${tableMarkdown}`;

  // Remove {{{table}}} from prBodyTemplate to avoid duplicate table
  if (config.prBodyTemplate) {
    config.prBodyTemplate = config.prBodyTemplate.replace('{{{table}}}', '');
  }
}

export async function createVulnerabilities(
  packages: PackageDependency[],
  rpmVulns: RpmVulnerabilities,
): Promise<Vulnerability[]> {
  const dummyPackageFileConfig = {
    packageFile: 'dummy.spec',
    deps: [],
    manager: 'rpm-lockfile',
    datasource: 'rpm-lockfile',
  };

  const queue = packages.map(
    (pkg) => (): Promise<DependencyVulnerabilities | null> =>
      rpmVulns.fetchDependencyVulnerability(dummyPackageFileConfig, pkg, true),
  );

  const results = await p.all(queue);
  const filteredResults = results.filter(is.truthy);
  const allVulnerabilities = filteredResults.flatMap(
    (result) => result.vulnerabilities,
  );
  const uniqueVulnerabilities = Array.from(
    new Map(
      allVulnerabilities.map((vuln) => [vuln.vulnerability.id, vuln]),
    ).values(),
  );

  return uniqueVulnerabilities;
}

export function applyVulnerabilityPRNotes(
  vulnerabilities: Vulnerability[],
  config: BranchConfig,
  upgrade: BranchUpgradeConfig,
  rpmVulns: RpmVulnerabilities,
): void {
  // this function is called multiple times for each lockfile in a PR, so we don't know
  // the final number of vulnerabilities in each isolated run. This can create a side
  // effect where first few vulnerabilities will have a description but the rest won't.

  const truncated =
    vulnerabilities.length + (config.prBodyNotes?.length ?? 0) > 10;
  const prBodyNotesList: string[] = [];

  for (const vulnerability of vulnerabilities) {
    const prBodyNotes = rpmVulns.generatePrBodyNotes(
      vulnerability.vulnerability,
      vulnerability.affected,
      truncated,
    );

    prBodyNotesList.push(...prBodyNotes);
  }

  config.prBodyNotes = [...coerceArray(config.prBodyNotes), ...prBodyNotesList];
  upgrade.prBodyNotes = [
    ...coerceArray(upgrade.prBodyNotes),
    ...prBodyNotesList,
  ];
}

export function determineSeverityAutomerge(
  vulnerabilities: Vulnerability[],
  config: BranchConfig,
  upgrade: BranchUpgradeConfig,
  rpmVulns: RpmVulnerabilities,
): void {
  let highestSeverity: string | null = null;

  for (const vulnerability of vulnerabilities) {
    const severityDetails = rpmVulns.extractSeverityDetails(
      vulnerability.vulnerability,
      vulnerability.affected,
    );

    const vulnerabilitySeverity = severityDetails.severityLevel.toUpperCase();

    if (
      highestSeverity === null ||
      severityOrder[vulnerabilitySeverity] > severityOrder[highestSeverity]
    ) {
      highestSeverity = vulnerabilitySeverity;
    }
  }

  if (highestSeverity !== null) {
    upgrade.vulnerabilitySeverity = highestSeverity;
  }

  for (const configUpgrade of config.upgrades) {
    if (configUpgrade.vulnerabilitySeverity) {
      const configSeverity = configUpgrade.vulnerabilitySeverity.toUpperCase();
      if (
        highestSeverity === null ||
        severityOrder[configSeverity] > severityOrder[highestSeverity]
      ) {
        highestSeverity = configSeverity;
      }
    }
  }

  if (config.rpmVulnerabilityAutomerge !== undefined) {
    const validValues = ['ALL', 'MEDIUM', 'HIGH', 'CRITICAL'];
    const configValue = config.rpmVulnerabilityAutomerge;

    const isInvalidAutomergeValue =
      !isString(configValue) ||
      !validValues.includes(configValue.toUpperCase());
    if (configValue !== null && isInvalidAutomergeValue) {
      logger.warn(
        { configValue, validValues },
        'Invalid rpmVulnerabilityAutomerge value',
      );
    } else if (
      config.rpmVulnerabilityAutomerge !== null &&
      highestSeverity !== null
    ) {
      if (config.rpmVulnerabilityAutomerge.toUpperCase() === 'ALL') {
        logger.debug(
          `Setting RPM vulnerability automerge to true ` +
            `(rpmVulnerabilityAutomerge: ${config.rpmVulnerabilityAutomerge}, ` +
            `highestSeverity: ${highestSeverity})`,
        );
        config.automerge = true;
      } else {
        const configSeverityLevel =
          severityOrder[config.rpmVulnerabilityAutomerge.toUpperCase()];
        const highestSeverityLevel = severityOrder[highestSeverity];

        if (highestSeverityLevel >= configSeverityLevel) {
          logger.debug(
            `Setting RPM vulnerability automerge to true ` +
              `(rpmVulnerabilityAutomerge: ${config.rpmVulnerabilityAutomerge}, ` +
              `highestSeverity: ${highestSeverity})`,
          );
          config.automerge = true;
        }
      }
    }
  }
}
