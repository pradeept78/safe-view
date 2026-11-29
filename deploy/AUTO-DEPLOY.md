# Automatic deploys

Every push to `main` runs all the tests on GitHub, including the screen tests in Chrome.
When they pass, GitHub logs in to the server and runs `deploy/docker-update.sh`, the same
script you run by hand. It backs up the database first. If any test fails, nothing is deployed.

You can watch each run under the **Actions** tab of the repository on GitHub.

## Turn it on (once, about 5 minutes)

GitHub needs its own key to log in to the server. Make a new one just for this, so your own
`safeview.pem` never leaves your Mac and the deploy key can be removed on its own later.

1. On your Mac, make the deploy key:

   ```bash
   ssh-keygen -t ed25519 -f ~/.ssh/safeview_deploy -N "" -C "github-actions-deploy"
   ```

2. Let that key log in to the server:

   ```bash
   cat ~/.ssh/safeview_deploy.pub | ssh -i "/Users/Pradeep_1/Downloads/per proj/safeview.pem" ubuntu@15.135.34.182 'cat >> ~/.ssh/authorized_keys'
   ```

3. Give GitHub the three secrets. Either in the browser, under the repository's
   **Settings > Secrets and variables > Actions > New repository secret**, or with the GitHub CLI:

   ```bash
   gh secret set DEPLOY_HOST --body "15.135.34.182" --repo pradeept78/safe-view
   ```

   ```bash
   gh secret set DEPLOY_USER --body "ubuntu" --repo pradeept78/safe-view
   ```

   ```bash
   gh secret set DEPLOY_SSH_KEY --repo pradeept78/safe-view < ~/.ssh/safeview_deploy
   ```

4. Start a run without pushing anything: **Actions > Test and deploy > Run workflow**.
   It should end with "Site is up".

## Turn it off

Delete the `DEPLOY_SSH_KEY` secret. Tests keep running on every push and the deploy step says
it was skipped. To stop the key working on the server too, remove the line ending in
`github-actions-deploy` from `~/.ssh/authorized_keys` on the server.

## Deploying by hand still works

```bash
cd ~/safe-view-docker && sudo bash deploy/docker-update.sh
```
