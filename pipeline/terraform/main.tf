# Builds one temporary shadow environment, in order: server, engine, database.
#
# module.server is in server.tf.json. The pipeline writes that file for each run,
# because its source is the infra repo folder named in the database's SLO file.
terraform {
  required_version = ">= 1.5"
}

# Installs the database engine with the infra repo's own playbook.
resource "terraform_data" "engine" {
  triggers_replace = [module.server.ip_address]

  provisioner "local-exec" {
    interpreter = ["node", "${var.steps_dir}/engine.js"]
    command     = path.root
    environment = { VM_IP = module.server.ip_address }
  }
}

# Isolates the server, restores the backup, masks it, then opens it.
resource "terraform_data" "database" {
  count            = var.restore_backup ? 1 : 0
  triggers_replace = [terraform_data.engine.id]

  provisioner "local-exec" {
    interpreter = ["node", "${var.steps_dir}/restore.js"]
    command     = path.root
    environment = { VM_IP = module.server.ip_address }
  }
}
