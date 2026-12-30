import { UIAbility } from '@kit.AbilityKit';
import { window } from '@kit.ArkUI';

import { foreground, Phone } from './Phone';

export default class EntryAbility extends UIAbility {
  onForeground(): void {
    foreground();
  }

  onBackground(): void {
    Phone.background = true;
  }

  async onWindowStageCreate(stage: window.WindowStage): Promise<void> {
    try {
      await stage.loadContent('pages/Index');
    } catch {
      console.error('Clowder: unable to load the ArkUI page');
    }
  }
}
