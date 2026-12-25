# Use plugins

Plugins add shortcuts, tools and agents to iCode. For example, your team’s code review plugin might offer a shortcut that summarizes review findings.

## Install and enable a plugin

1. In iCode, enter `/plugins install ./review-kit --scope workdir`. Replace `./review-kit` with a plugin directory, ZIP file or Git repository URL. To install it for multiple projects, use `--scope user`. Review the source and permissions before confirming.
2. Enter `/plugins` to see installed plugins and shortcuts. Choose **View details** to check the source and settings.
3. If the plugin provides extensions, choose **Manage extensions**. To configure a different agent, press **F2**, select a saved main agent and open **Plugins**.

Only enable extensions you trust. Python extensions run inside iCode with your permissions.

## Choose where to enable an extension

After installation, enter `/agents plugins` to check which extensions are enabled for the current agent.

- To try an extension in one project, choose **Enable here**.
- For a globally installed plugin, choose **Enable globally** to turn it on by default. Directories with their own settings keep them.
- To exclude a project, choose **Disable here**. Choose **Use default** to remove the exception later.

Changes are saved when you confirm and take effect when you close F2. If prompted to **Reauthorize**, review the new permissions in the affected directory before confirming.

For packaging, command-line options and workflows, see the [plugin reference](./plugins.md).
