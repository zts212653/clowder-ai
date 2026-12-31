import { UIAbility } from '@kit.AbilityKit';
import { window } from '@kit.ArkUI';

export default class EntryAbility extends UIAbility {
  async onWindowStageCreate(stage: window.WindowStage): Promise<void> {
    try {
      const mainWindow = await stage.getMainWindow();
      mainWindow.setWindowBackgroundColor('#F1F4F5');
    } catch {
      // Background tint is optional; continue loading the gate screen.
    }
    try {
      await stage.loadContent('pages/Index');
    } catch {
      console.error('Unable to load the desktop workbench');
    }
  }
}
