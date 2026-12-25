// Job: Query Tuning
//
// Tunes one slow query: copies production, tests the AI's fixes on the copy, and opens
// a pull request for the first one that passes. Started by the SLO monitor job.
//
// Needs a Windows agent with Git, Node.js, Terraform, OpenSSH and VirtualBox. Run this
// job, the golden copy job and the monitor job on the same agent: they share its state.
//
// Credentials:
//   vm-ssh-key                 SSH Username with private key, the login for new servers
//   shadow-db-owner-password   Secret text, the owner password on shadow databases only
//   anthropic-api-key          Secret text, for the Claude API
//   clone.source.credentials   SSH Username with private key, for the backup server
//   monitor.credentials        Username with password, see the PostgreSQL module README
//   delivery.credentials       Secret text, a GitHub token that can push and open pull requests
pipeline {
    agent any

    parameters {
        string(name: 'DB_SERVER', description: 'Host, as in targets/hosts/<host>.yml')
        string(name: 'DB_NAME', description: 'The database setting in its targets/database file')
        string(name: 'FINGERPRINT', description: 'Query that breached its SLO')
        string(name: 'BREACH_AT', description: 'When the breach began, for example 2026-12-24T17:30:00Z')
        string(name: 'MEAN_MS', defaultValue: '', description: 'Average time during the breach')
    }

    options {
        buildDiscarder(logRotator(numToKeepStr: '200'))
        timeout(time: 12, unit: 'HOURS')
    }

    stages {
        stage('Install') {
            steps { powershell 'foreach ($d in "pipeline", "module") { Push-Location $d; npm ci --no-fund; if ($LASTEXITCODE) { exit 1 }; Pop-Location }' }
        }

        stage('Tune') {
            steps {
                script {
                    def keys = powershell(returnStdout: true, script: 'node pipeline/tune.js credentials --server $env:DB_SERVER --database $env:DB_NAME; exit $LASTEXITCODE').trim().split('\\|')
                    withCredentials([
                        sshUserPrivateKey(credentialsId: 'vm-ssh-key', keyFileVariable: 'SSH_KEY', usernameVariable: 'SSH_USER'),
                        string(credentialsId: 'shadow-db-owner-password', variable: 'DB_OWNER_PASSWORD'),
                        string(credentialsId: 'anthropic-api-key', variable: 'ANTHROPIC_API_KEY'),
                        sshUserPrivateKey(credentialsId: keys[0], keyFileVariable: 'BACKUP_KEY'),
                        usernamePassword(credentialsId: keys[1], usernameVariable: 'DB_USER', passwordVariable: 'DB_PASSWORD'),
                        string(credentialsId: keys[2], variable: 'GITHUB_TOKEN')
                    ]) {
                        powershell 'node pipeline/tune.js run --server $env:DB_SERVER --database $env:DB_NAME "--fingerprint=$env:FINGERPRINT" --breach-at $env:BREACH_AT "--mean-ms=$env:MEAN_MS"; exit $LASTEXITCODE'
                    }
                }
            }
        }
    }

    post {
        // Add your email or chat step here to be told about failures.
        failure { echo "Tuning failed for ${params.FINGERPRINT} on ${params.DB_SERVER}/${params.DB_NAME}" }
    }
}
