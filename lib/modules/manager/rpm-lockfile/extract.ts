import { logger } from '../../../logger/index.ts';
import { getSiblingFileName, readLocalFile } from '../../../util/fs/index.ts';
import { parseSingleYaml } from '../../../util/yaml.ts';
import { RpmDatasource } from '../../datasource/rpm/index.ts';
import { id as rpmVersioning } from '../../versioning/rpm/index.ts';
import type { PackageDependency, PackageFileContent } from '../types.ts';
import { RedHatRPMLockfile } from './schema.ts';

export async function extractPackageFile(
  _content: string,
  packageFile: string,
): Promise<PackageFileContent | null> {
  logger.debug(`rpm.extractPackageFile(${packageFile})`);

  const extension = packageFile.split('.').pop();
  const lockFile = getSiblingFileName(packageFile, `rpms.lock.${extension}`);

  logger.debug(`RPM lock file: ${lockFile}`);

  const lockFileContent = await readLocalFile(lockFile, 'utf8');
  if (!lockFileContent) {
    logger.debug(`Failed to find RPM lock file at ${lockFile}`);
    return {
      lockFiles: [lockFile],
      deps: [],
    };
  }

  let parsed: RedHatRPMLockfile;
  try {
    parsed = parseSingleYaml(lockFileContent, {
      customSchema: RedHatRPMLockfile,
    });
  } catch (err) {
    logger.debug({ err, lockFile }, 'Failed to parse RPM lock file');
    return {
      lockFiles: [lockFile],
      deps: [],
    };
  }

  const depsByKey = new Map<string, PackageDependency>();
  for (const arch of parsed.arches) {
    for (const pkg of arch.packages) {
      // Deduplicate identical name+EVR across arches; keep distinct EVRs.
      const key = `${pkg.name}@${pkg.evr}`;
      if (depsByKey.has(key)) {
        continue;
      }
      depsByKey.set(key, {
        depName: pkg.name,
        packageName: pkg.name,
        currentValue: pkg.evr,
        currentVersion: pkg.evr,
        lockedVersion: pkg.evr,
        datasource: RpmDatasource.id,
        versioning: rpmVersioning,
        // Packages live only in the lockfile; routine updates are LFM-only.
        // lockfile-only still allows OSV / vulnerability scanning at extract.
        skipReason: 'lockfile-only',
        skipStage: 'extract',
      });
    }
  }

  const deps = [...depsByKey.values()];
  logger.debug(
    { packageFile, lockFile, depCount: deps.length },
    'Extracted RPM lockfile dependencies',
  );

  return {
    lockFiles: [lockFile],
    deps,
  };
}
