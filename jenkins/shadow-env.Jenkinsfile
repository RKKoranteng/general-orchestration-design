// Job: Shadow Environment
//
// Builds or removes one temporary shadow environment: server, engine and database.
// Run it by hand to rehearse, build or destroy. Tuning runs build their own.
//
// Needs a Windows agent with Git, Node.js, Terraform and VirtualBox.
//
// Credentials:
//   vm-ssh-key                 SSH Username with private key, the login for new servers
//   shadow-db-owner-password   Secret text, the owner password on shadow databases only
//   clone.source.credentials   SSH Username with private key, for the backup server
pipeline {
    agent any

    parameters {
        choice(name: 'ACTION', choices: ['rehearse', 'build', 'destroy'], description: 'rehearse builds an empty database, so it works without a backup.')
        string(name: 'DB_SERVER', description: 'Host, as in targets/hosts/<host>.yml')
        string(name: 'DB_NAME', description: 'The database setting in its targets/database file')
        string(name: 'FINGERPRINT', description: 'Query that breached its SLO')
        string(name: 'BREACH_AT', description: 'Restore to this time, for example 2026-12-24T17:30:00Z')
        string(name: 'RUN_ID', description: 'Environment to destroy')
    }

    options { buildDiscarder(logRotator(numToKeepStr: '200')) }

    stages {
        stage('Install') {
            steps { powershell 'Set-Location pipeline; npm ci --no-fund; exit $LASTEXITCODE' }
        }

        stage('Rehearse') {
            when { expression { params.ACTION == 'rehearse' } }
            steps {
                withCredentials([
                    sshUserPrivateKey(credentialsId: 'vm-ssh-key', keyFileVariable: 'SSH_KEY', usernameVariable: 'SSH_USER'),
                    string(credentialsId: 'shadow-db-owner-password', variable: 'DB_OWNER_PASSWORD')
                ]) {
                    powershell 'node pipeline/shadow.js build --rehearse --server $env:DB_SERVER --database $env:DB_NAME; exit $LASTEXITCODE'
                }
            }
        }

        stage('Build') {
            when { expression { params.ACTION == 'build' } }
            steps {
                script {
                    def backupKey = powershell(returnStdout: true, script: 'node pipeline/shadow.js credentials --server $env:DB_SERVER --database $env:DB_NAME; exit $LASTEXITCODE').trim()
                    withCredentials([
                        sshUserPrivateKey(credentialsId: 'vm-ssh-key', keyFileVariable: 'SSH_KEY', usernameVariable: 'SSH_USER'),
                        string(credentialsId: 'shadow-db-owner-password', variable: 'DB_OWNER_PASSWORD'),
                        sshUserPrivateKey(credentialsId: backupKey, keyFileVariable: 'BACKUP_KEY')
                    ]) {
                        powershell 'node pipeline/shadow.js build --server $env:DB_SERVER --database $env:DB_NAME "--fingerprint=$env:FINGERPRINT" --breach-at $env:BREACH_AT; exit $LASTEXITCODE'
                    }
                }
            }
        }

        stage('Destroy') {
            when { expression { params.ACTION == 'destroy' } }
            steps { powershell 'node pipeline/shadow.js destroy --id $env:RUN_ID; exit $LASTEXITCODE' }
        }
    }

    post {
        // Add your email or chat step here to be told about failures.
        failure { echo "Shadow environment ${params.ACTION} failed for ${params.DB_SERVER}/${params.DB_NAME}${params.RUN_ID}" }
    }
}
