# TeMo'b en direct — carte 3D du réseau de Thionville & du Val de Fensch

Carte 3D interactive du réseau de bus TeMo'b (Thionville–Fensch), alimentée par les données
ouvertes de [transport.data.gouv.fr](https://transport.data.gouv.fr/datasets/offre-de-transport-du-reseau-temob-syndicat-mixte-des-transports-urbains-thionville-fensch).

Moteur : **MapLibre GL JS** (vectoriel, rendu GPU) avec fond [OpenFreeMap](https://openfreemap.org)
et bâtiments extrudés en 3D.

## Lancer

- Ouvrir `index.html` dans un navigateur récent (fonctionne aussi en `file://`), ou
- `python3 -m http.server` puis http://localhost:8000

## Fonctionnalités

- **Réseau complet** : 54 lignes, 265 tracés, 1 035 arrêts, couleurs officielles du GTFS.
- **Carte 3D** : bâtiments en relief (hauteurs OpenStreetMap), caméra inclinée, boussole.
- **Bus 3D** : en vue réseau, icône 3/4 détaillée (toit, flanc vitré, roues, ombre) ; à partir du
  zoom 16 / en suivi, vrais volumes extrudés (carrosserie, bandeau vitré, toit) qui tournent avec la
  carte et la caméra.
- **Temps réel** : flux GTFS-RT `trip_updates` (Keolis Thionville Fensch) rafraîchi toutes les 25 s.
  Le flux ne publiant pas les positions GPS, la position est interpolée sur le tracé à partir des
  horaires temps réel. À chaque nouveau relevé, la vitesse est corrigée (accélération / ralentissement
  bornés) pour recoller à la prévision sans téléportation.
- **Bus estimés** : les courses non couvertes par le temps réel sont affichées d'après l'horaire
  théorique du jour, en gris pointillé : une couleur de ligne est réservée aux bus réellement
  diffusés, et chaque bus porte la mention « en direct » ou « estimé » (fiche, ligne, compteurs,
  départs, barre d'état). Une légende en haut du panneau des lignes rappelle les deux états.
- **Isoler une ligne** : clic sur une ligne (liste ou tracé) → tracé mis en avant, autres lignes
  estompées, bus des autres lignes masqués, arrêts de la ligne affichés, caméra cadrée sur la ligne.
- **Suivi d'un bus** : clic sur un bus → zoom 3D sur le véhicule, la caméra s'oriente dans sa direction
  de marche (vue 3/4) et le suit, avec une synchronisation image/caméra à 30 fps ; la ligne du bus est
  surlignée à sa couleur exacte. Vitesse estimée, prochain arrêt et ETA. Bouton « Arrêter le suivi »
  ou geste sur la carte pour reprendre la main.
- **Statistiques réseau** : bouton graphique dans l'en-tête (ou `?stats=1`) → couverture temps réel
  (% de bus qui remontent leur position), retard moyen et médian, ponctualité, répartition
  en avance / à l'heure / léger retard / retard > 5 min, et tableau par ligne trié par retard.
- **Panneaux de départs** : depuis la fiche d'un arrêt, bouton « Ouvrir le panneau des départs » →
  affichage plein écran façon métro. Chaque départ a une pastille rouge (en direct) ou un cercle
  pointillé gris (estimé). Lien partageable `?panneau=<id_arrêt>` et bouton « Copier le lien ».
- **Masquer l'interface** : bouton en bas à droite pour dégager toute l'interface (panneaux, contrôles,
  barre d'état) et ne garder que la carte.
- Recherche d'arrêt / de ligne, départs temps réel + théoriques, liens directs `?ligne=30`,
  `?arret=2523`, `?panneau=2523` et `?stats=1`.

## Optimisations

- Rendu MapLibre GL : lignes, arrêts et bus en couches GPU (plus de centaines de marqueurs DOM).
- Icônes de bus dessinées une fois en canvas (2 variantes × 54 lignes) puis réutilisées comme images.
- Flux visuel des bus à ~18 fps en vue réseau et 30 fps en suivi, synchronisé avec la caméra pour
  éviter tout décalage ; le rendu est suspendu quand un panneau plein écran est ouvert.
- Rendu suspendu quand l'onglet est masqué ; rafraîchissement réseau différé au retour.
- Tracés décodés à la demande et projections arrêt→tracé mises en cache.
- Horaires théoriques préfiltrés une fois par jour selon `calendar.txt` + `calendar_dates.txt`.
- `data.js` compact : tracés en polylignes encodées, horaires en base 36 avec deltas (1,8 Mo).
- Zoom des arrêts/étiquettes géré nativement par le moteur (pas de reconstruction au déplacement).

## Données

- GTFS statique : `https://transport.data.gouv.fr/resources/80459/download`
- GTFS-RT : `https://proxy.transport.data.gouv.fr/resource/fluo-temob-thionville-gtfs-rt`
- `data.js` est généré par `build_data.py` à partir du GTFS décompressé dans `data/gtfs/`.
  Relancer `python3 build_data.py` après une mise à jour du GTFS.
- Fond vectoriel et bâtiments : OpenFreeMap (OpenMapTiles), © OpenStreetMap.

Licence Ouverte 2.0 — données © Fluo Grand Est / Keolis Thionville Fensch.
