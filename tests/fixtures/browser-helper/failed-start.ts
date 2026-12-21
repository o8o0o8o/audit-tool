import { launchSupplied } from '../../helpers/browser';

async function main(): Promise<void> {
  try {
    await launchSupplied(process.env.CHROME_PATH ?? '');
    console.log('RESOLVED');
  } catch (error) {
    console.log(`REJECTED: ${(error as Error).message}`);
  }
}

void main();
