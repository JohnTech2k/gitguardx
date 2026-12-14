import { NodeGitExecutor } from './git/gitExecutor';
import { DashboardViewModel } from './types/git';
import { GitGuardSidebarProvider } from './ui/sidebarProvider';
import { StatusBarController } from './ui/statusBarController';

export const GitExecutorHolder = {
  defaultExecutor: (): NodeGitExecutor => new NodeGitExecutor(),
};

export function createExtensionServices(): {
  pushModelUpdate: (
    statusBar: StatusBarController,
    sidebarProvider: GitGuardSidebarProvider,
    viewModel: DashboardViewModel,
  ) => void;
} {
  return {
    pushModelUpdate: (statusBar, sidebarProvider, viewModel) => {
      statusBar.update(viewModel);
      sidebarProvider.updateModel(viewModel);
    },
  };
}
